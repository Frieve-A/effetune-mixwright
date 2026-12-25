import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createFakeDocument } from '../../external/effetune/tests/helpers/fake-dom.mjs';

const assetsIndex = process.argv.indexOf('--assets');
assert.ok(assetsIndex >= 0, 'Pass --assets <generated WebView directory>');
const assets = path.resolve(process.argv[assetsIndex + 1]);
const assetText = relative => readFile(path.join(assets, relative), 'utf8');
const assetModule = relative => import(pathToFileURL(path.join(assets, relative)).href);

test('native editor interaction does not request browser audio input', async t => {
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { sessionStorage: {}, location: { search: '' } }),
    document: new EventTarget()
  });
  t.after(() => Object.assign(globalThis, previous));

  const { AudioManager } = await assetModule('vst-audio-manager.js');
  const manager = new AudioManager();
  t.after(() => clearInterval(manager.telemetryTimer));
  manager.contextManager.audioContext = { state: 'running' };

  const capture = t.mock.method(manager.ioManager, 'beginReacquireAudioInput', async () => {
    throw new DOMException('Test blocked capture', 'NotAllowedError');
  });
  await manager.powerPolicyController.requestResumeFromUserInteraction('pointer');
  assert.equal(capture.mock.callCount(), 0);
});

test('legacy SFZ Note Player references instantiate the current instrument under its stable type', async () => {
  const { PluginManager } = await assetModule('js/plugin-manager.js');
  const { getSerializablePluginStateShort } = await assetModule('js/utils/serialization-utils.js');
  const manager = new PluginManager();
  const { pluginDefinitions } = manager.parsePluginsDefinition(await assetText('plugins/plugins.txt'));
  const canonicalName = 'SoundFont Note Player';
  const type = pluginDefinitions.get(canonicalName)?.className;
  assert.equal(type, 'SFZNotePlayerPlugin');
  assert.equal(pluginDefinitions.has('SFZ Note Player'), false);
  manager.pluginClasses[canonicalName] = class SFZNotePlayerPlugin {
    name = canonicalName;
    enabled = true;
    getParameters() { return { type: this.constructor.name, enabled: this.enabled }; }
  };
  for (const reference of ['SFZ Note Player', type, canonicalName]) {
    assert.equal(manager.isPluginAvailable(reference), true);
    const plugin = manager.createPlugin(reference, { audioHostActive: false });
    assert.equal(plugin.constructor.name, type);
    assert.equal(getSerializablePluginStateShort(plugin).nm, canonicalName);
  }
  assert.equal(manager.isPluginAvailable('SFZ'), false);
});

test('hosted Audio Unit and VST 3 nodes remain loadable without an installed catalog', async () => {
  const { PluginManager } = await assetModule('js/plugin-manager.js');
  const { PluginListManager } = await assetModule('js/ui/plugin-list-manager.js');
  const { applySerializedState } = await assetModule('js/utils/serialization-utils.js');
  const { PLUGIN_SUPPORT_SCRIPTS } = await assetModule('js/plugin-support-scripts.js');
  const manager = new PluginManager();
  const { categories, pluginDefinitions } = manager.parsePluginsDefinition(await assetText('plugins/plugins.txt'));
  manager.effectCategories = categories;
  const context = vm.createContext({ window: {}, console, atob, btoa });
  for (const script of PLUGIN_SUPPORT_SCRIPTS.filter(name =>
    name === 'plugins/plugin-base.js' || name === 'plugins/hosted-plugin.js')) {
    vm.runInContext(await assetText(script), context);
  }
  for (const [name, cid] of [['Audio Unit', '0123456789ABCDEF01234567'],
    ['VST 3', '0123456789ABCDEF0123456789ABCDEF']]) {
    const { className, path: script } = pluginDefinitions.get(name);
    vm.runInContext(await assetText(`${script}.js`), context);
    manager.pluginClasses[name] = context.window[className];
    assert.equal(manager.isPluginAvailable(name), true);
    const plugin = manager.createPlugin(name, { audioHostActive: false });
    applySerializedState(plugin, { name, enabled: true, parameters: { cid, st: 'AP8=' } });
    assert.equal(plugin.constructor.name, className);
    assert.equal(plugin.cid, cid);
    assert.equal(plugin.getWorkletPluginData().unavailable, true);
    assert.equal(plugin.getWorkletPluginData().parameters.st, undefined);
    assert.equal(plugin.getSerializableParameters().st, 'AP8=');
  }
  const sections = PluginListManager.prototype.listSections.call({ pluginManager: manager });
  assert.equal(sections.some(([name]) => name === 'Audio Unit' || name === 'VST 3'), false);
});

test('Headphone EQ accepts normalized AutoEQ links and sends other measurements to local file import', async () => {
  const context = vm.createContext({
    window: {}, document: {}, URL, console, setTimeout, clearTimeout,
    MutationObserver: class { observe() {} disconnect() {} }
  });
  for (const script of ['plugins/plugin-base.js', 'plugins/fir-asset-eq.js', 'plugins/eq/headphone_eq.js']) {
    vm.runInContext(await assetText(script), context);
  }
  const plugin = new context.window.HeadphoneEQPlugin();
  const reads = [];
  const fetches = [];
  const statuses = [];
  context.fetch = async url => {
    fetches.push(url);
    return { ok: true, text: async () => 'AutoEQ response' };
  };
  plugin._loadText = async read => {
    reads.push(read);
    return (await read()) === 'AutoEQ response';
  };
  plugin._setStatus = (...status) => statuses.push(status);
  plugin._renderStatus = () => {};
  assert.equal(await plugin._loadUrl('https://github.com/jaakkopasanen/AutoEq/blob/master/results/Example.csv'), true);
  assert.deepEqual(fetches, ['https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/Example.csv']);
  for (const url of ['https://example.com/measurement.csv',
    'https://raw.githubusercontent.com/jaakkopasanen/AutoEq-copy/master/measurement.csv']) {
    assert.equal(await plugin._loadUrl(url), false);
    assert.match(statuses.at(-1)[0], /choose Load Measurement/);
    assert.equal(statuses.at(-1)[1], 'error');
  }
  assert.equal(reads.length, 1);
  assert.equal(fetches.length, 1);

  plugin._scheduleDesign = () => {};
  const gridSize = vm.runInContext('HEADPHONE_EQ_GRID.length', context);
  const curve = Array(gridSize).fill(0);
  const measured = { key: 'measured', label: 'Measured', mr: curve, mt: curve, mn: 'Measured', tn: 'Target', me: false };
  const waiting = { ...measured, key: 'waiting', label: 'Waiting', mt: [], mn: 'Waiting', tn: '' };
  plugin.setSerializedParameters({ selectedMeasurements: [measured, waiting] });
  assert.deepEqual(JSON.parse(JSON.stringify(plugin.getSerializableParameters().selectedMeasurements)),
    [measured, waiting]);
  assert.equal(plugin._hasCorrection(), false);
  plugin.setSerializedParameters({ mr: curve, mt: curve,
    selectedMeasurements: [{ key: 'measured', label: 'Measured' }] });
  assert.equal(plugin._hasCorrection(), true);
  plugin.setSerializedParameters({ selectedMeasurements: [] });
  assert.equal(plugin.selectedMeasurements.length, 0);
  assert.equal(plugin._selectionNotice, '');
  plugin.setSerializedParameters({ selectedMeasurements: [{}] });
  assert.match(plugin._selectionNotice, /could not be restored/);
});

async function spaceKeyFixture() {
  const app = await assetText('js/app.js');
  const match = app.match(/import \{ (install(?:VstSpaceKeyHandler|SpaceKeyGuard)) \} from '([^']+)'/);
  assert.ok(match, 'The application must install its Space key handler');
  const module = await import(new URL(match[2], pathToFileURL(path.join(assets, 'js/app.js'))));
  const listeners = [];
  const calls = [];
  const windowRef = {
    addEventListener(type, handler, capture = false) { listeners.push({ type, handler, capture }); },
    async vst_forwardHostSpace(down, shift) { calls.push({ down, shift }); return true; }
  };
  module[match[1]](windowRef);
  const dispatch = (type, options = {}, consume) => {
    const event = { type, key: ' ', target: { tagName: 'BODY' }, isTrusted: true,
      defaultPrevented: false, cancelBubble: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.cancelBubble = true; }, ...options };
    for (const listener of listeners.filter(value => value.type === type && value.capture)) {
      listener.handler(event);
    }
    consume?.(event);
    if (!event.cancelBubble) {
      for (const listener of listeners.filter(value => value.type === type && !value.capture)) {
        listener.handler(event);
      }
    }
    return event;
  };
  return { calls, dispatch };
}

test('unused Space reaches the host once per press while its page-scroll default stays cancelled', async () => {
  for (const target of [{ tagName: 'BODY' }, { tagName: 'DIV' }, { tagName: 'INPUT', type: 'range' }]) {
    const { calls, dispatch } = await spaceKeyFixture();
    assert.equal(dispatch('keydown', { target }).defaultPrevented, true);
    assert.equal(dispatch('keydown', { target, repeat: true }).defaultPrevented, true);
    dispatch('keyup', { target });
    assert.deepEqual(calls, [{ down: true, shift: false }, { down: false, shift: false }]);
    dispatch('keydown', { target });
    dispatch('keyup', { target });
    assert.equal(calls.length, 4, 'a second press can stop playback again');
  }
});

test('Space remains available to text entry, focused controls and application handlers', async () => {
  const { calls, dispatch } = await spaceKeyFixture();
  for (const target of [
    { tagName: 'INPUT', type: 'text' }, { tagName: 'INPUT', type: 'checkbox' },
    { tagName: 'INPUT', type: 'radio' }, { tagName: 'TEXTAREA' }, { tagName: 'SELECT' },
    { tagName: 'BUTTON' }, { tagName: 'SUMMARY' }, { tagName: 'DIV', isContentEditable: true }
  ]) {
    assert.equal(dispatch('keydown', { target }).defaultPrevented, false);
    dispatch('keyup', { target });
  }
  dispatch('keydown', {}, event => event.preventDefault());
  dispatch('keyup');
  dispatch('keydown', {}, event => { event.preventDefault(); event.stopPropagation(); });
  dispatch('keyup');
  assert.deepEqual(calls, []);
});

test('the upstream Visualizer keeps Space for its hand tool without toggling host playback', async () => {
  const { VisualizerEditor } = await assetModule('js/visualizer/visualizer-editor.js');
  const { calls, dispatch } = await spaceKeyFixture();
  const stage = { tagName: 'DIV' };
  let handTool = false;
  const editor = { open: true, view: { stage }, setHandTool(value) { handTool = value; } };
  const event = dispatch('keydown', { target: stage }, value =>
    VisualizerEditor.prototype.onStageKeyDown.call(editor, value));
  assert.equal(handTool, true);
  assert.equal(event.defaultPrevented, true);
  dispatch('keyup', { target: stage });
  assert.deepEqual(calls, []);
});

test('Space forwarding preserves Shift, ignores composition and modified shortcuts, and balances focus changes', async () => {
  const { calls, dispatch } = await spaceKeyFixture();
  for (const options of [{ ctrlKey: true }, { altKey: true }, { metaKey: true },
    { isComposing: true }, { keyCode: 229 }, { key: 'Enter' }]) {
    assert.equal(dispatch('keydown', options).defaultPrevented, false);
    dispatch('keyup', options);
  }
  dispatch('keydown', { isTrusted: false });
  dispatch('keyup', { isTrusted: false });
  dispatch('keydown', { repeat: true });
  dispatch('keyup');
  assert.deepEqual(calls, []);
  assert.equal(dispatch('keydown', { key: 'Spacebar', shiftKey: true }).defaultPrevented, true);
  dispatch('keyup', { target: { tagName: 'INPUT', type: 'text' }, ctrlKey: true, shiftKey: true });
  assert.deepEqual(calls, [{ down: true, shift: true }, { down: false, shift: true }]);
  dispatch('keydown');
  dispatch('blur');
  dispatch('keyup');
  assert.deepEqual(calls.slice(2), [{ down: true, shift: false }, { down: false, shift: false }]);
});

test('shared history snapshots and restoration retain native logical plugin IDs', async () => {
  const { HistoryManager } = await assetModule('js/ui/pipeline/history-manager.js');
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = {};
  globalThis.document = { querySelector: () => null };
  try {
    let synchronized = 0;
    const audioManager = {
      pipelineA: [{ id: 42, name: 'Gain', value: 2 }], pipelineB: [], currentPipeline: 'A', workletNode: {},
      dispatchEvent() {}, setMasterBypass() {},
      getCurrentPipeline() { return this.currentPipeline === 'B' ? this.pipelineB : this.pipelineA; },
      synchronizeHistoryState() { synchronized++; }
    };
    const pluginManager = {
      nextPluginId: 1,
      createPlugin(name) {
        return { id: this.nextPluginId++, name, setEnabled(value) { this.enabled = value; },
          setParameters(parameters) { this.value = parameters.value; } };
      }
    };
    const history = new HistoryManager({ audioManager, pluginManager, expandedPlugins: new Set(), core: {
      getSerializablePluginState: plugin => ({ nm: plugin.name, en: true, value: plugin.value }),
      updatePipelineUI() {}, updateAllPluginDisplayState() {}
    } });
    const snapshot = history.createSnapshot();
    assert.equal(snapshot.pipelineA[0].id, 42);
    history.history = [snapshot];
    history.historyIndex = 0;
    assert.equal(history.matchesRecordedPluginState(audioManager.pipelineA[0]), true);
    history.loadStateFromHistory();
    assert.equal(audioManager.pipelineA[0].id, 42);
    assert.equal(audioManager.pipelineA[0].value, 2);
    assert.ok(pluginManager.nextPluginId > 42);
    assert.equal(synchronized, 1);
  } finally {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  }
});

test('hosted plug-in Undo restores evicted bodies and Redo restores an explicit clear', async () => {
  const { HistoryManager } = await assetModule('js/ui/pipeline/history-manager.js');
  const { PluginManager } = await assetModule('js/plugin-manager.js');
  const { getSerializablePluginStateShort } = await assetModule('js/utils/serialization-utils.js');
  const context = vm.createContext({ window: {}, console, atob, btoa, clearTimeout });
  for (const script of ['plugins/plugin-base.js', 'plugins/hosted-plugin.js',
    'plugins/vst3/vst3_plugin.js', 'plugins/au/au_plugin.js']) {
    vm.runInContext(await assetText(script), context);
  }
  const pluginManager = new PluginManager();
  pluginManager.pluginClasses = { 'VST 3': context.window.Vst3Plugin, 'Audio Unit': context.window.AuPlugin };
  const createPlugin = pluginManager.createPlugin.bind(pluginManager);
  pluginManager.createPlugin = name => createPlugin(name, { audioHostActive: false });
  const vst = pluginManager.createPlugin('VST 3');
  const au = pluginManager.createPlugin('Audio Unit');
  const originalBodies = [btoa('VST snapshot'.repeat(1024)), btoa('Audio Unit snapshot'.repeat(1024))];
  vst.setParameters({ cid: '0123456789ABCDEF0123456789ABCDEF', st: originalBodies[0] });
  au.setParameters({ cid: '0123456789ABCDEF01234567', st: originalBodies[1] });
  const published = [];
  const audioManager = {
    pipelineA: [vst], pipelineB: [au], currentPipeline: 'A', workletNode: {},
    getCurrentPipeline() { return this.pipelineA; },
    dispatchEvent() {}, setMasterBypass() {},
    synchronizeHistoryState() {
      published.push([this.pipelineA[0].st, this.pipelineB[0].st]);
    }
  };
  const history = new HistoryManager({ audioManager, pluginManager, expandedPlugins: new Set(), core: {
    getSerializablePluginState: getSerializablePluginStateShort,
    updatePipelineUI() {}, updateAllPluginDisplayState() {}
  } });
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: {}, document: { querySelector: () => null } });
  try {
    history.saveState();
    history.saveState();
    assert.equal(history.history.length, 1);
    for (const side of ['pipelineA', 'pipelineB']) {
      const snapshot = history.history[0][side][0];
      assert.equal(Object.hasOwn(snapshot, 'st'), false);
      assert.ok(snapshot.sh);
      assert.ok(JSON.stringify(snapshot).length < 512);
    }
    vst.setParameters({ st: '' });
    au.setParameters({ st: '' });
    history.saveState();

    // One other plug-in can evict both bodies while their history entry remains reachable.
    const other = pluginManager.createPlugin('VST 3');
    for (let index = 0; index < 129; index++) {
      other.setParameters({ st: btoa(String(index)) });
    }
    history.undo();
    assert.deepEqual(published.at(-1), originalBodies);
    history.redo();
    assert.deepEqual(published.at(-1), ['', '']);
  } finally {
    Object.assign(globalThis, previous);
  }
});

test('effect panel gestures save native state and retain lock/collapse across A/B copies and undo', async () => {
  const { PipelineItemBuilder } = await assetModule('js/ui/pipeline/pipeline-item-builder.js');
  const { PipelineSectionHandler } = await assetModule('js/ui/pipeline/pipeline-section-handler.js');
  const { HistoryManager } = await assetModule('js/ui/pipeline/history-manager.js');
  const { AudioManager } = await assetModule('js/audio-manager.js');
  const { getSerializablePluginStateShort } = await assetModule('js/utils/serialization-utils.js');
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: {}, document: { querySelector: () => null } });
  try {
    const pluginManager = { nextPluginId: 1, createPlugin(name) {
      return { id: this.nextPluginId++, name, enabled: true, value: 2,
        getParameters() { return { value: this.value }; },
        setEnabled(value) { this.enabled = value; },
        setParameters(parameters) { this.value = parameters.value; } };
    } };
    const published = [], restored = [];
    const audioManager = { pipelineA: [pluginManager.createPlugin('Gain')], pipelineB: [], currentPipeline: 'A', workletNode: {},
      getCurrentPipeline() { return this.currentPipeline === 'B' ? this.pipelineB : this.pipelineA; },
      dispatchEvent() {}, setMasterBypass() {}, _configureWasmAssetTargetResolver() {},
      persistPluginUIState() { published.push(this.getCurrentPipeline().map(getSerializablePluginStateShort)); },
      synchronizeHistoryState() { restored.push(this.getCurrentPipeline().map(getSerializablePluginStateShort)); }
    };
    const pipelineManager = { audioManager, pluginManager, expandedPlugins: new Set(), core: {
      getSerializablePluginState: getSerializablePluginStateShort,
      updatePipelineUI() {}, updateAllPluginDisplayState() {}, updateURL() {}
    } };
    audioManager.pipelineManager = pipelineManager;
    const history = pipelineManager.historyManager = new HistoryManager(pipelineManager);
    const builder = Object.create(PipelineItemBuilder.prototype);
    Object.assign(builder, { audioManager, pipelineCore: { ...pipelineManager.core, pipelineManager } });
    history.saveState();
    const plugin = audioManager.pipelineA[0];
    plugin._uiLocked = true;
    plugin._uiCollapsed = true;
    builder.saveUIState();
    assert.equal(published[0][0]._uiLocked, true);
    assert.equal(published[0][0]._uiCollapsed, true);
    audioManager.pipelineB = AudioManager.prototype._copyPipeline.call(audioManager, audioManager.pipelineA);
    assert.equal(audioManager.pipelineB[0]._uiLocked, true);
    assert.equal(audioManager.pipelineB[0]._uiCollapsed, true);
    history.undo();
    assert.equal(audioManager.pipelineA[0]._uiLocked, false);
    assert.equal(audioManager.pipelineA[0]._uiCollapsed, false);
    history.redo();
    assert.equal(audioManager.pipelineA[0]._uiLocked, true);
    assert.equal(audioManager.pipelineA[0]._uiCollapsed, true);
    assert.equal(restored.length, 2, 'undo and redo both publish through native history synchronization');
    const section = Object.assign(Object.create(PipelineSectionHandler.prototype), {
      audioManager, pipelineCore: { itemBuilder: builder },
      findSectionRange: () => ({ startIndex: 0, endIndex: audioManager.pipelineA.length }),
      updateAllTooltips() {}
    });
    audioManager.pipeline = audioManager.pipelineA;
    for (const expand of [false, true]) {
      section.expandCollapseSection(audioManager.pipeline[0], expand);
      assert.equal(audioManager.pipeline[0]._uiCollapsed, !expand);
      assert.equal(published.at(-1)[0]._uiCollapsed === true, !expand,
        'section menu expansion publishes the same native state as individual panels');
    }
    assert.equal(published.length, 3);
  } finally { Object.assign(globalThis, previous); }
});

test('bundled controller module graph exposes VST app choices and steps presets', async () => {
  const { MidiControllerManager } = await assetModule('js/midi/midi-controller-manager.js');
  assert.equal(MidiControllerManager.prototype.isSupported.call({ navigator: { requestMIDIAccess() {} } }), true);
  assert.equal(MidiControllerManager.prototype.isSupported.call({ navigator: {} }), false);
  const { APP_TARGETS, getAppTarget } = await assetModule('js/midi/app-targets.js');
  const { MidiMappingDialog } = await assetModule('js/midi/midi-mapping-dialog.js');
  const dialog = new MidiMappingDialog({ manager: {}, windowRef: {
    document: { createElement: tag => new Element(tag) }
  } });
  const select = new Element('select');
  const existing = { type: '_global', param: 'playPause', element: 0 };
  dialog.populateParameterSelect(select, '_global', existing);
  assert.deepEqual(select.children.map(option => option.value), ['masterBypass:0', 'abToggle:0', 'preset:0']);
  assert.equal(existing.param, 'playPause');
  assert.equal(getAppTarget(existing.param), APP_TARGETS.playPause);
  const loads = [];
  const presetManager = {
    currentPresetName: 'Alpha',
    async getLoadablePresets() { return { Beta: {}, Alpha: {} }; },
    async loadPreset(name) { loads.push(name); this.currentPresetName = name; }
  };
  APP_TARGETS.preset.run({ pipelineManager: { presetManager } }, 1);
  await until(() => loads.length === 1);
  assert.deepEqual(loads, ['Beta']);
});

test('bundled Visualizer module graph retains viewport menu clamping', async () => {
  await assetModule('js/visualizer/visualizer-editor.js');
  const { clampMenuToViewport } = await assetModule('js/ui/visualizer-shared.js');
  const previousWindow = globalThis.window;
  globalThis.window = { innerWidth: 640, innerHeight: 480 };
  try {
    const menu = { style: { left: '630px', top: '470px' },
      getBoundingClientRect: () => ({ width: 120, height: 90 }) };
    clampMenuToViewport(menu);
    assert.deepEqual(menu.style, { left: '516px', top: '386px' });
    menu.style = { left: '-20px', top: '-10px' };
    clampMenuToViewport(menu);
    assert.deepEqual(menu.style, { left: '4px', top: '4px' });
  } finally { globalThis.window = previousWindow; }
});

test('Visualizer add-item choices omit player items while preserving imported item types', async () => {
  const { VisualizerEditor } = await assetModule('js/visualizer/visualizer-editor.js');
  const { ITEM_TYPES, createDefaultLayout } = await assetModule('js/visualizer/visualizer-model.js');
  const previousDocument = globalThis.document;
  const reachedChoices = new Error('Reached add-item choices');
  let choices;
  globalThis.document = {
    createElement: () => ({
      children: [], classList: { add() {} },
      replaceChildren() { this.children = []; },
      appendChild(child) { this.children.push(child); return child; }
    })
  };
  try {
    const editor = {
      navigationContent: document.createElement('div'), root: document.createElement('div'),
      view: { layout: createDefaultLayout() }, t: key => key,
      group: () => document.createElement('div'), button() {},
      field(_parent, label, _kind, _value, _action, options) {
        if (label !== 'visualizer.item') return;
        choices = options.values.map(([type]) => type);
        throw reachedChoices;
      }
    };
    assert.throws(() => VisualizerEditor.prototype.buildPanels.call(editor), error => error === reachedChoices);
    assert.ok(ITEM_TYPES.includes('lyrics'), 'Lyrics remains a supported saved item type');
    assert.ok(ITEM_TYPES.includes('video'), 'Video remains a supported saved item type');
    assert.ok(choices.includes('counter'));
    assert.ok(choices.includes('lyrics'));
    assert.ok(choices.includes('tuning-meter'));
    const { TYPES_3D } = await assetModule('js/visualizer/visualizer-3d-types.js');
    for (const type of Object.keys(TYPES_3D)) assert.ok(choices.includes(type), type);
    const excluded = ['video', 'playback-control', 'seek-bar', 'track-info'];
    for (const type of excluded) assert.ok(ITEM_TYPES.includes(type));
    assert.deepEqual(choices.toSorted(), ITEM_TYPES.filter(type => !excluded.includes(type)).toSorted());
  } finally { globalThis.document = previousDocument; }
});

test('bundled Visualizer system presets retain all upstream presets including Lyric Stage', async () => {
  const sourceDirectory = new URL('../../external/effetune/presets/visualizer/', import.meta.url);
  const { VisualizerPresetStore } = await assetModule('js/visualizer/visualizer-preset-store.js');
  const { ASPECT_FILES } = await assetModule('js/visualizer/visualizer-model.js');
  const store = new VisualizerPresetStore({ fetch: async url => ({
    ok: true, json: async () => JSON.parse(await readFile(url, 'utf8'))
  }) });
  const bundled = await store.loadSystemPresets();
  const files = (await readdir(sourceDirectory)).filter(file => file.endsWith('.json')).sort();
  assert.deepEqual((await readdir(path.join(assets, 'presets/visualizer')))
    .filter(file => file.endsWith('.json')).sort(), files);
  for (const file of files) {
    const expected = JSON.parse(await readFile(new URL(file, sourceDirectory), 'utf8'));
    const actual = JSON.parse(await assetText(`presets/visualizer/${file}`));
    if (['16x9.json', '9x16.json'].includes(file)) assert.ok(Object.hasOwn(actual, 'Lyric Stage'));
    assert.deepEqual(actual, expected, `${file} retains all presets, including Lyric Stage and Cinema Strip`);
    const aspect = Object.keys(ASPECT_FILES).find(aspect => ASPECT_FILES[aspect] === file);
    assert.deepEqual(bundled[aspect], expected);
  }
});

test('existing Lyrics layouts survive normalization, sharing and same-name user preset storage', async () => {
  const { normalizeLayout, snapshotLayout, encodeLayoutShare, decodeLayoutShare } =
    await assetModule('js/visualizer/visualizer-model.js');
  const { VisualizerPresetStore } = await assetModule('js/visualizer/visualizer-preset-store.js');
  const upstream = JSON.parse(await readFile(new URL(
    '../../external/effetune/presets/visualizer/16x9.json', import.meta.url), 'utf8'));
  const original = upstream['Lyric Stage'];
  const lyrics = original.items.filter(item => item.type === 'lyrics');
  assert.ok(lyrics.length > 0);
  for (const item of lyrics) delete item.params.lyricsRuby;
  const saved = new Map();
  const store = new VisualizerPresetStore();
  store.request = async (_name, _mode, action) => action({
    put: (layout, name) => saved.set(name, structuredClone(layout)),
    get: name => saved.get(name)
  });
  for (const showReadings of [true, false]) {
    if (!showReadings) for (const item of lyrics) item.params.lyricsRuby = false;
    const normalized = normalizeLayout(original);
    assert.deepEqual(normalized.items.filter(item => item.type === 'lyrics'), lyrics.map(item => ({
      ...item, params: { lyricsPart: '', lyricsVerse: '', ...item.params, lyricsRuby: showReadings }
    })));
    const snapshot = snapshotLayout(original);
    assert.deepEqual(decodeLayoutShare(encodeLayoutShare(original)), snapshot);
    await store.saveUserPreset('Lyric Stage', original);
    assert.deepEqual(await store.getUserPreset('Lyric Stage'), snapshot);
  }
});

test('bundled Visualizer reads transient host metadata without an internal player', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  let metadata = null;
  const view = { uiManager: { audioManager: { getNowPlayingMetadata: () => metadata } } };
  assert.equal(VisualizerView.prototype.metadata.call(view), null);
  metadata = { title: '曲名 🎵', album: 'アルバム', artist: '演奏者',
    artwork: [{ src: 'data:image/png;base64,iVBORw0KGgo=' }] };
  assert.equal(VisualizerView.prototype.metadata.call(view), metadata);
  metadata = { title: '', album: 'Album only', artist: '', artwork: [] };
  assert.equal(VisualizerView.prototype.metadata.call(view), metadata, 'partial tags do not require a title');
  metadata = null;
  assert.equal(VisualizerView.prototype.metadata.call(view), null);
});

test('bundled Visualizer delegates host lyrics only when the layout uses them', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const lyrics = { data: { synced: true, lines: [{ time: 1, text: 'First line' }] },
    time: 1.5, duration: 30, isStopped: false };
  const view = { hasLyrics: false, uiManager: { audioManager: {
    getVisualizerLyrics: () => assert.fail('layouts without Lyrics must not parse the host payload')
  } } };
  assert.equal(VisualizerView.prototype.lyrics.call(view), null);
  const manager = view.uiManager.audioManager;
  view.hasLyrics = true;
  manager.getVisualizerLyrics = () => lyrics;
  assert.equal(VisualizerView.prototype.lyrics.call(view), lyrics);
  manager.getVisualizerLyrics = () => null;
  assert.equal(VisualizerView.prototype.lyrics.call(view), null);
  delete manager.getVisualizerLyrics;
  assert.equal(VisualizerView.prototype.lyrics.call(view), null);
});

test('bundled Visualizer lyrics never advertise click-to-seek', async () => {
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const view = { editor: { open: false }, hasLyrics: true,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) },
    renderer: { lyricsSeekTime: () => assert.fail('host project seeking is unavailable') } };
  assert.equal(VisualizerView.prototype.lyricsSeekTime.call(view,
    { clientX: 50, clientY: 50, target: {} }), null);
});

async function hostCounterFixture(t) {
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    window: { location: { search: '' }, electronAPI: {}, addEventListener() {}, removeEventListener() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} }
  });
  t.after(() => Object.assign(globalThis, previous));
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { AudioManager } = await assetModule('vst-audio-manager.js');
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const audioManager = new AudioManager();
  clearInterval(audioManager.telemetryTimer);
  const createView = () => ({ layout: { items: [{ id: 'counter', type: 'counter' }] },
    uiManager: { audioManager },
    counters: VisualizerView.prototype.counters });
  return { audioManager, VisualizerView, createView, setNow: value => { now = value; },
    transport: (samples, playing, sampleRate = 48000) => audioManager.applyNativeHostTransport({
      hostTransport: { available: true, projectTimeSamples: samples, sampleRate, playing }
    }) };
}

test('Visualizer Counter shares host display time and cannot reset on click or editor reopen', async t => {
  const { audioManager, VisualizerView, createView, setNow, transport } = await hostCounterFixture(t);
  let view = createView();
  const descriptor = now => view.counters(now).get('counter');
  assert.deepEqual(descriptor(100), { time: 0, trackIndex: 0, external: false, playing: false,
    speed: 1, source: 'vst-host-project', stamp: .1 });
  setNow(1000);
  transport(96000, false);
  assert.equal(descriptor(1000).time, 2);
  assert.equal(descriptor(5000).time, 2, 'paused time never advances with wall time');
  setNow(6000);
  transport(96000, true);
  assert.equal(descriptor(6000).time, 2);
  const advancing = descriptor(6100);
  assert.equal(advancing.time, 2.1);
  assert.equal(advancing.stamp, 6.1, 'the display clock and stamp use the supplied now');
  assert.equal(advancing.playing, true);
  assert.equal(descriptor(9000).time, 2.2, 'unchanged playing positions advance only to the cap');
  assert.equal(VisualizerView.prototype.resetCounter.call(view, 'counter', 9000), false);
  view = createView();
  assert.equal(descriptor(9000).time, 2.2, 'a reopened view shares the audio manager clock');
  setNow(10000);
  transport(48000, true);
  assert.equal(descriptor(10000).time, 1, 'backward seeks reset exactly');
  setNow(11000);
  transport(-24000, false);
  assert.equal(descriptor(11000).time, 0);
  audioManager.applyNativeHostTransport({ hostTransport: null });
  assert.equal(descriptor(20000).time, 0);
  assert.equal(descriptor(20000).playing, false);
  assert.equal(VisualizerView.prototype.videoFrame.call(view), null);
});

test('Visualizer Counter remains continuous under jitter until a backward seek', async t => {
  const { createView, setNow, transport } = await hostCounterFixture(t);
  const view = createView();
  const rate = 44100, block = 2048, blockMs = block / rate * 1000;
  transport(rate, true, rate);
  let previous = view.counters(0).get('counter');
  let nextFrame = 1000 / 60;
  let samples = rate;
  const frame = now => {
    setNow(now);
    const current = view.counters(now).get('counter');
    const advance = current.time - previous.time;
    const elapsed = current.stamp - previous.stamp;
    assert.ok(advance >= 0, 'animateCounterFrame requires nonnegative advance');
    assert.ok(elapsed >= 0 && elapsed <= .5);
    assert.ok(Math.abs(advance - elapsed) <= Math.max(.06, elapsed * .25),
      'jitter remains within the upstream Counter continuity tolerance');
    assert.ok(current.time <= samples / rate + .2);
    previous = current;
  };
  for (let index = 1; index <= 12; index++) {
    const observed = index * blockMs + (index % 2 ? 18 : -8);
    while (nextFrame < observed) {
      frame(nextFrame);
      nextFrame += 1000 / 60;
    }
    setNow(observed);
    samples = rate + index * block;
    transport(samples, true, rate);
    frame(observed);
  }
  setNow(1000);
  transport(rate / 2, true, rate);
  const sought = view.counters(1000).get('counter');
  assert.equal(sought.time, .5);
  assert.ok(sought.time - previous.time < 0, 'a real backward seek is a discontinuity');
});

test('Visualizer Counter and lyrics share compensated time with or without a lyrics snapshot', async t => {
  const { audioManager, createView, setNow, transport } = await hostCounterFixture(t);
  const view = createView();
  audioManager.dspPipelineLatencySamples = 4800;
  setNow(1000);
  transport(480000, true);
  setNow(1080);
  const withoutLyrics = view.counters(1080).get('counter').time;
  assert.equal(withoutLyrics, 9.98);
  assert.equal(audioManager.getVisualizerLyrics(), null);
  const timeOffset = 2;
  audioManager.applyNativeLyrics({ lyricsRevision: 1,
    lyrics: { format: 'lrc', text: '[00:01.00]First line', timeOffset, duration: 30 } });
  const lyrics = audioManager.getVisualizerLyrics();
  assert.ok(lyrics);
  const counter = view.counters(1080).get('counter');
  assert.equal(counter.time, lyrics.time + timeOffset);
  assert.equal(counter.time, withoutLyrics);
  assert.equal(counter.stamp, 1.08);
  audioManager.applyNativeLyrics({ lyricsRevision: 2, lyrics: null });
  assert.equal(view.counters(1080).get('counter').time, withoutLyrics);
});

test('excluded desktop entries leave ordinary A/B availability and imported player items intact', async () => {
  const { UIManager } = await assetModule('js/ui-manager.js');
  const html = await assetText('effetune.html');
  assert.ok(!html.includes('id="doubleBlindTestButton"'));
  assert.ok(!html.includes('id="browserButton"'));
  const manager = { audioManager: { pipelineA: [], pipelineB: [] },
    copyAToBButton: {}, copyBToAButton: {}, isDoubleBlindActive: () => false,
    refreshApplicationMenu() {} };
  UIManager.prototype.updatePipelineMenuState.call(manager);
  assert.equal(manager.copyAToBButton.disabled, false);
  assert.equal(manager.copyBToAButton.disabled, false);
  manager.audioManager.pipelineB = null;
  UIManager.prototype.updatePipelineMenuState.call(manager);
  assert.equal(manager.copyAToBButton.disabled, false);
  assert.equal(manager.copyBToAButton.disabled, true);
  assert.equal(await UIManager.prototype.showBrowserView.call(manager), false);
  const { createDefaultLayout, createItem, normalizeLayout, snapshotLayout, encodeLayoutShare, decodeLayoutShare } =
    await assetModule('js/visualizer/visualizer-model.js');
  const layout = createDefaultLayout();
  for (const type of ['video', 'playback-control', 'seek-bar', 'track-info']) {
    const item = createItem(type, `imported-${type}`);
    layout.items.push(item);
    assert.deepEqual(normalizeLayout(layout).items.find(candidate => candidate.id === item.id), item);
  }
  assert.deepEqual(decodeLayoutShare(encodeLayoutShare(layout)), snapshotLayout(layout));
});

test('categorized settings select supported UI panels and retain category selection', async () => {
  const source = await assetText('js/electron/configIntegration.js');
  const selectCategory = source.match(/  function selectCategory\(category\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(selectCategory);
  const categories = ['general', 'startup', 'display', 'controllers'];
  assert.ok(source.includes(`const categories = ${JSON.stringify(categories).replaceAll('"', "'").replaceAll(',', ', ')};`));
  assert.ok(source.includes('id="config-panel-${category}" hidden>'));
  const unsupported = ['powerSaving', 'offlineOutput', 'network'];
  const nodes = Object.fromEntries([...categories, ...unsupported].flatMap(category => {
    const panel = new Element('div');
    panel.hidden = true;
    return [[`config-panel-${category}`, panel], [`config-category-${category}`, new Element('button')]];
  }));
  const context = { document: { getElementById: id => nodes[id] } };
  vm.runInNewContext(`const categories = ${JSON.stringify(categories)}; let selectedConfigCategory = 'general';
    ${selectCategory}
    this.select = selectCategory; this.selected = () => selectedConfigCategory;`, context);
  context.select('general');
  assert.equal(nodes['config-panel-general'].hidden, false);
  for (const category of ['startup', 'display']) {
    context.select(category);
    assert.equal(nodes[`config-panel-${category}`].hidden, false);
    assert.equal(nodes['config-panel-general'].hidden, true);
  }
  context.select('controllers');
  assert.equal(nodes['config-panel-general'].hidden, true);
  assert.equal(nodes['config-panel-controllers'].hidden, false);
  assert.equal(context.selected(), 'controllers');
  context.select(context.selected());
  assert.equal(nodes['config-panel-controllers'].hidden, false);
  for (const category of [...unsupported, 'startup', 'display']) assert.equal(nodes[`config-panel-${category}`].hidden, true);
});

test('automatic columns use available width while preserving the saved manual count', async () => {
  const { PipelineColumnManager } = await assetModule('js/ui/pipeline/pipeline-column-manager.js');
  const previous = Object.fromEntries(['window', 'document', 'localStorage', 'requestAnimationFrame']
    .map(key => [key, globalThis[key]]));
  const storage = new Map([['pipelineColumns', '3']]);
  const saved = [];
  let automaticColumns = 2;
  let rendered = 0;
  Object.assign(globalThis, {
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, String(value)) },
    window: { appConfig: { pipelineColumnMode: 'auto' }, uiManager: { layoutMode: { isMobile: false } },
      electronIntegration: { saveConfig: config => saved.push(config) } },
    document: { documentElement: { style: { setProperty() {} } }, getElementById: () => null },
    requestAnimationFrame: action => action()
  });
  try {
    const manager = new PipelineColumnManager({ audioManager: {}, pipelineList: null });
    manager.getAutomaticColumnCount = () => automaticColumns;
    manager.rebuildPipelineColumns = columns => { rendered = columns; };
    manager.updatePipelineColumns(manager.getCurrentColumns());
    assert.equal(rendered, 2);
    automaticColumns = 1;
    manager.adjustColumnsToWindow();
    assert.equal(rendered, 1);
    assert.equal(manager.getCurrentColumns(), 3);
    assert.equal(storage.get('pipelineColumns'), '3');
    assert.equal(saved.length, 0, 'responsive layout does not overwrite the manual preference');
    window.appConfig.pipelineColumnMode = 'manual';
    manager.updatePipelineColumns(manager.getCurrentColumns());
    assert.equal(rendered, 3);
    assert.deepEqual(saved, [{ columns: 3 }]);
  } finally { Object.assign(globalThis, previous); }
});

test('VST config loads supported startup views and normal PCM quality without losing preferences', async () => {
  for (const startupView of ['effects', 'visualizer', 'library', 'browser', undefined]) {
    const context = await bootstrap(async () => ({ ok: true,
      config: { startupView, theme: 'paper', spectrumOverlayQuality: 'hq', spectrumOverlayPeakHold: true, future: 42 } }));
    const { config } = await context.window.electronAPI.loadConfig();
    assert.equal(config.startupView, startupView === 'visualizer' ? 'visualizer' : 'effects');
    assert.equal(config.spectrumOverlayQuality, 'normal');
    assert.equal(config.spectrumOverlayPeakHold, true);
    assert.equal(config.theme, 'paper');
    assert.equal(config.future, 42);
  }
});

test('deferred VST startup opens MIDI controllers but ignores standalone audio device preferences', async () => {
  const source = await assetText('js/app.js');
  const deferredStartup = source.match(/    runDeferredStartupTasks\(\) \{[\s\S]*?\n    \}/)?.[0];
  assert.ok(deferredStartup);
  const window = { audioPreferences: { midiInputDeviceKey: 'input', midiOutputDeviceKey: 'output' } };
  const App = vm.runInNewContext(`(class { ${deferredStartup} })`, { window, isAndroidHost: () => false });
  const calls = [];
  const app = Object.assign(new App(), {
    startupConfig: { midiController: { mappings: [{}] } },
    async ensureMidiControllerManager() { calls.push('controller'); },
    async applyMidiInputPreference() { calls.push('input'); },
    async applyMidiOutputPreference() { calls.push('output'); }
  });
  app.runDeferredStartupTasks();
  assert.deepEqual(calls, ['controller']);
});

test('Visualizer startup preference opens once without changing host pipeline state', async () => {
  const source = await assetText('js/app.js');
  const methods = ['applyStartupViewPreference', 'openConfiguredStartupView'].map(name => {
    const match = source.match(new RegExp(`    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`));
    assert.ok(match);
    return match[0];
  });
  const diagnostics = [];
  const App = vm.runInNewContext(`(class { ${methods.join('\n')} })`, {
    console: { error: (...args) => diagnostics.push(args) }
  });
  for (const startupView of ['effects', 'visualizer', 'library', undefined]) {
    for (const visualizerStartupExpanded of [true, false, undefined]) {
      for (const showSucceeded of [true, false]) {
        const app = new App();
        let opened = 0;
        const expanded = [];
        app.startupConfig = { startupView, visualizerStartupExpanded };
        app.uiManager = { async showVisualizerView() { opened++; return showSucceeded; },
          visualizerView: { setExpanded: value => expanded.push(value) } };
        await Promise.all([app.applyStartupViewPreference(), app.applyStartupViewPreference()]);
        assert.equal(opened, startupView === 'visualizer' ? 1 : 0);
        const shouldExpand = startupView === 'visualizer' && visualizerStartupExpanded === true && showSucceeded;
        assert.deepEqual(expanded, shouldExpand ? [true] : []);
      }
    }
  }
  const app = new App();
  const errors = [];
  const failure = new Error('Test navigation failure');
  app.startupConfig = { startupView: 'visualizer' };
  app.uiManager = { async showVisualizerView() { throw failure; },
    setError: (...args) => errors.push(args) };
  await app.applyStartupViewPreference();
  assert.deepEqual(diagnostics, [['Error opening Visualizer startup view:', failure]]);
  assert.deepEqual(errors, [['Visualizer could not be opened. Please try the Visualizer button.', true]]);
});

test('startup navigation waits for native readiness and settles before revealing the view', async () => {
  const appSource = await assetText('js/app.js');
  const { UIManager } = await assetModule('js/ui-manager.js');
  const method = name => {
    const match = appSource.match(new RegExp(`    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}`));
    assert.ok(match, `Missing ${name}`);
    return match[0];
  };
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const [startupView, dspReady, disabled, initiallyReady = false] of [
      ['visualizer', true, false], ['effects', true, false],
      ['visualizer', false, false], ['visualizer', true, true], ['visualizer', true, false, true]
    ]) {
      const document = Object.assign(new Element('document'), {
        documentElement: new Element('html'), body: new Element('body'), hidden: false
      });
      document.documentElement.classList.add('app-starting');
      const pluginsLoaded = Promise.withResolvers();
      const hostInfo = Promise.withResolvers();
      const rebuiltInfo = Promise.withResolvers();
      const viewReady = Promise.withResolvers();
      let hostRequested = false;
      let refreshRequested = false;
      let rebuilds = 0;
      let startupErrorsHandled = false;
      const openedStatuses = [];
      const window = { location: { search: '' }, audioPreferences: { useWasmDsp: !disabled },
        electronAPI: {}, addEventListener() {}, removeEventListener() {},
        __effetuneHostCall: async (type, payload) => {
          if (type === 'pipeline/rebuild') { rebuilds++; return { ok: true }; }
          if (type !== 'host/getInfo') return { ok: true };
          if (payload?.startup) { hostRequested = true; return hostInfo.promise; }
          refreshRequested = true;
          return rebuiltInfo.promise;
        } };
      Object.assign(globalThis, { window, document });
      const { AudioManager } = await assetModule('vst-audio-manager.js');
      const { VisualizerSources } = await assetModule('js/visualizer/visualizer-sources.js');
      const pipelineA = [{ id: 17 }], pipelineB = [{ id: 42, name: 'DC Offset', enabled: true,
        getParameters: () => ({ of: .25 }),
        getWorkletPluginData(parameters) { return { id: this.id, type: 'DCOffsetPlugin', enabled: true, parameters }; } }];
      const audioManager = new AudioManager();
      clearInterval(audioManager.telemetryTimer);
      Object.assign(audioManager, { pipelineA, pipelineB, currentPipeline: 'B',
        pipelineProcessor: { setPipeline() {}, setMasterBypass() {} },
        prefetchDspModule() { assert.fail('startup must not prefetch browser DSP'); },
        applyNativeBypass() {}, applyHostAutomationDeltas() {}
      });
      const sources = new VisualizerSources(audioManager);
      assert.equal(sources.getStatus(), disabled ? 'disabled' : 'unavailable');
      const context = { window, document, console, MIC_DENIED_PREFIX: 'Audio Error: Microphone',
        displayAppVersion: async () => {}, waitForStylesheets: async () => {},
        requestAnimationFrame: callback => queueMicrotask(callback) };
      vm.runInNewContext(`this.App = class { ${['initialize', 'applyStartupViewPreference',
        'openConfiguredStartupView'].map(method).join('\n')} };`, context, {
        filename: path.join(assets, 'js/app.js'),
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
      });
      const uiManager = Object.assign(Object.create(UIManager.prototype), {
        updateLoadingProgress() {}, initPluginList() {}, initDragAndDrop() {}, initAudio() {},
        updatePipelineUI() {}, isDoubleBlindActive: () => false, hideLibraryView() {},
        setError: message => assert.fail(message),
        async ensureVisualizerView() {
          openedStatuses.push(sources.getStatus());
          await viewReady.promise;
        },
        visualizerView: { show() { document.body.classList.add('view-visualizer'); }, updateVisibility() {} }
      });
      const app = Object.assign(new context.App(), { startupConfig: { startupView }, audioManager, uiManager,
        pluginManager: { loadPlugins: () => pluginsLoaded.promise },
        initializeAudioWorklet: async () => true,
        initializeAndBuildPipeline: async () => { assert.equal(await audioManager.rebuildPipeline(), ''); return true; },
        setupEventListeners() {}, handleErrors() { startupErrorsHandled = true; }, scheduleDeferredStartupTasks() {},
        hasSavedPipelineState: async () => true,
        maybeStartOnboardingTour: async () => {} });
      window.app = app;
      const initialized = app.initialize();
      assert.deepEqual(openedStatuses, [], 'no navigation while plugin definitions load');
      pluginsLoaded.resolve();
      await until(() => hostRequested);
      assert.deepEqual(openedStatuses, [], 'no navigation before the native startup handshake');
      hostInfo.resolve({ dspReady: initiallyReady, contextGeneration: 7, engineSampleRate: 48000, channels: 2 });
      if (!initiallyReady) {
        await until(() => refreshRequested);
        assert.equal(rebuilds, 1);
        assert.deepEqual(openedStatuses, [], 'no navigation before post-rebuild readiness settles');
        assert.equal(document.documentElement.classList.contains('app-starting'), true);
      }
      rebuiltInfo.resolve({ dspReady, contextGeneration: 7 });
      if (startupView === 'visualizer') {
        await until(() => openedStatuses.length === 1);
        assert.equal(startupErrorsHandled, true);
        assert.deepEqual(openedStatuses, [disabled ? 'disabled' : dspReady ? 'ready' : 'unavailable']);
        assert.equal(document.documentElement.classList.contains('app-starting'), true);
        assert.notEqual(app.initialized, true);
      }
      viewReady.resolve();
      await initialized;
      await app.applyStartupViewPreference();
      assert.equal(openedStatuses.length, startupView === 'visualizer' ? 1 : 0);
      assert.equal(document.body.classList.contains('view-visualizer'), startupView === 'visualizer');
      assert.equal(document.documentElement.classList.contains('app-starting'), false);
      assert.equal(app.initialized, true);
      assert.equal(audioManager.pipelineA, pipelineA);
      assert.equal(audioManager.pipelineB, pipelineB);
      assert.equal(audioManager.currentPipeline, 'B');
      assert.equal(rebuilds, initiallyReady ? 0 : 1);
      sources.dispose();
      clearTimeout(audioManager.latencyServiceTimer);
      audioManager.nativePort.close();
    }
  } finally { Object.assign(globalThis, previous); }
});

test('a native Spectrum Tap build preserves HQ configuration and reveals the quality control', async () => {
  const context = await bootstrap(async serialized => JSON.parse(serialized).type === 'host/getInfo'
    ? { ok: true, nativeSpectrumTap: true }
    : { ok: true, config: { spectrumOverlayQuality: 'hq', spectrumOverlayPeakHold: true } });
  const { config } = await context.window.electronAPI.loadConfig();
  assert.equal(config.spectrumOverlayQuality, 'hq');
  assert.equal(config.spectrumOverlayPeakHold, true);
  assert.equal(context.window.__effetuneNativeSpectrum, true);
  assert.equal(context.document.documentElement.classList.contains('effetune-vst-native-spectrum'), true);
});

test('bundled settings persist supported choices and restore rejected edits', async () => {
  const bootstrapSource = await assetText('vst-bootstrap.js');
  for (const id of ['frequency-preview-sound', 'sfz-size-limit', 'pipeline-column-mode', 'visualizer-hdr']) {
    assert.ok(bootstrapSource.includes(`.config-dialog .device-section:has(#${id}),`),
      `${id} must be visible in VST settings`);
  }
  const { showConfigDialog } = await assetModule('js/electron/configIntegration.js');
  const previous = { window: globalThis.window, document: globalThis.document };
  try {
    for (const success of [true, false]) {
      let saved = { theme: 'midnight', startupView: 'effects', spectrumOverlayPeakHold: false,
        spectrumOverlayQuality: 'normal', frequencyPreviewSound: 'sine', sfzMaxSizeMiB: 256,
        pipelineColumnMode: 'auto', future: 42 };
      const calls = [];
      const applied = [];
      const hdrStorage = new Map();
      const hdrApplied = [];
      const context = await bootstrap(async serialized => {
        const call = JSON.parse(serialized);
        calls.push(call);
        if (call.type === 'config/load') return { ok: true, config: saved };
        if (call.type === 'host/getInfo') return { ok: true, nativeSpectrumTap: false };
        if (success) saved = call.payload.config;
        return { ok: true, success, error: success ? undefined : 'Test save rejection' };
      });
      globalThis.window = context.window;
      globalThis.document = createFakeDocument();
      window.localStorage = { getItem: key => hdrStorage.get(key), setItem: (key, value) => hdrStorage.set(key, value) };
      window.uiManager = { t: key => key, setThemePreference: theme => applied.push(['theme', theme]), setError() {},
        visualizerView: { setHdrEnabled: enabled => hdrApplied.push(enabled) } };
      window.SpectrumOverlay = { setSettings: settings => applied.push(['spectrum', settings]) };
      await showConfigDialog(true, {});
      assert.equal(document.getElementById('startup-view-browser'), null);
      assert.equal(document.getElementById('network-output-rate'), null);
      assert.equal(document.getElementById('network-output-depth'), null);
      const theme = document.getElementById('theme-select');
      assert.deepEqual(theme.children.map(option => option.value), ['graphite', 'paper', 'midnight', 'ember', 'mint']);
      const sound = document.getElementById('frequency-preview-sound');
      assert.deepEqual(sound.children.map(option => option.value), ['sine', 'bandpassNoise']);
      const sfzLimit = document.getElementById('sfz-size-limit');
      assert.deepEqual(sfzLimit.children.map(option => option.value), ['64', '128', '256', '512', '1024']);
      const columnMode = document.getElementById('pipeline-column-mode');
      assert.deepEqual(columnMode.children.map(option => option.value), ['manual', 'auto']);
      const originalError = console.error;
      try {
        if (!success) console.error = () => {};
        theme.value = 'paper';
        await theme.dispatchEvent('change');
        await document.getElementById('startup-view-visualizer').dispatchEvent('change');
        const display = document.getElementById('spectrum-overlay-display');
        display.value = 'peakHold';
        await display.dispatchEvent('change');
        assert.equal(display.value, success ? 'peakHold' : 'instant');
        sound.value = 'bandpassNoise';
        await sound.dispatchEvent('change');
        assert.equal(sound.value, success ? 'bandpassNoise' : 'sine');
        sfzLimit.value = '1024';
        await sfzLimit.dispatchEvent('change');
        assert.equal(sfzLimit.value, success ? '1024' : '256');
        columnMode.value = 'manual';
        await columnMode.dispatchEvent('change');
        assert.equal(columnMode.value, success ? 'manual' : 'auto');
        const hdr = document.getElementById('visualizer-hdr');
        hdr.checked = true;
        await hdr.dispatchEvent('change');
      } finally { console.error = originalError; }
      assert.equal(theme.value, success ? 'paper' : 'midnight');
      assert.equal(saved.startupView, success ? 'visualizer' : 'effects');
      assert.equal(saved.spectrumOverlayPeakHold, success);
      assert.equal(saved.frequencyPreviewSound, success ? 'bandpassNoise' : 'sine');
      assert.equal(saved.sfzMaxSizeMiB, success ? 1024 : 256);
      assert.equal(saved.pipelineColumnMode, success ? 'manual' : 'auto');
      assert.equal(hdrStorage.get('effetune_visualizer_hdr'), 'true');
      assert.deepEqual(hdrApplied, [true]);
      assert.equal(saved.future, 42);
      assert.equal(calls.filter(call => call.type === 'config/save').length, 6);
      assert.deepEqual(applied, success ? [['theme', 'paper'], ['spectrum', { quality: 'normal', peakHold: true }]] : []);
      await document.getElementById('close-btn').dispatchEvent('click');
      await showConfigDialog(true, {});
      assert.equal(document.getElementById('theme-select').value, saved.theme);
      assert.equal(document.getElementById('startup-view-visualizer').checked, success);
      assert.equal(document.getElementById('spectrum-overlay-display').value, success ? 'peakHold' : 'instant');
      assert.equal(document.getElementById('frequency-preview-sound').value, saved.frequencyPreviewSound);
      assert.equal(document.getElementById('sfz-size-limit').value, String(saved.sfzMaxSizeMiB));
      assert.equal(document.getElementById('pipeline-column-mode').value, saved.pipelineColumnMode);
      assert.equal(document.getElementById('visualizer-hdr').checked, true);
      await document.getElementById('close-btn').dispatchEvent('click');
    }
  } finally { Object.assign(globalThis, previous); }
});

test('SFZ browser imports files or folders, preserves cancellation and loads a selected instrument', async () => {
  const { NativeSfzLibraryService } = await assetModule('js/sfz/native-service.js');
  const { openSfzLibraryBrowser } = await assetModule('js/sfz/browser.js');
  for (const mode of ['files', 'folder']) for (const cancelled of [true, false]) {
    const banks = ['a', 'b'].map((letter, index) => ({ id: letter.repeat(24), name: `Instrument ${index}`,
      selectedPath: `instrument-${index}.sfz`, importedAt: `2026-10-${14 + index}T00:00:00Z` }));
    const calls = [];
    let registered = [];
    const context = await bootstrap(async serialized => {
      const call = JSON.parse(serialized);
      calls.push(call);
      if (call.type === 'sfz/list') return { ok: true, data: registered };
      assert.equal(call.type, 'sfz/select');
      if (!cancelled) registered = banks;
      return { ok: true, data: cancelled ? null : { banks } };
    });
    const service = new NativeSfzLibraryService(context.window.electronAPI.sfzLibraryV1);
    service.readMetadata = null;
    const loaded = [];
    const previous = { document: globalThis.document, window: globalThis.window };
    Object.assign(globalThis, { document: context.document, window: context.window });
    try {
      const browser = openSfzLibraryBrowser({ service, onLoad: entry => loaded.push(entry.id) });
      await browser.render();
      const button = flatten(browser.element).find(node => node.tagName === 'BUTTON' &&
        node.textContent === (mode === 'files' ? 'Import files…' : 'Import folder…'));
      await button.click();
      const selection = calls.filter(call => call.type === 'sfz/select');
      assert.equal(selection.length, 1);
      assert.deepEqual(selection[0].payload, { mode });
      const rows = flatten(browser.element).filter(node => node.classList.contains('ir-library-entry'));
      assert.equal(rows.length, cancelled ? 0 : 2);
      if (!cancelled) {
        assert.deepEqual((await service.list()).map(entry => entry.importedAt), banks.map(bank => bank.importedAt));
        const sort = flatten(browser.element).find(node => node.tagName === 'SELECT');
        sort.value = 'recent';
        await sort.dispatch('change');
        const recent = byClass(browser.element, 'ir-library-entry');
        assert.equal(flatten(recent).find(node => node.tagName === 'STRONG').textContent, banks[1].name);
        await flatten(recent).find(node => node.tagName === 'BUTTON' && node.textContent === 'Load').click();
        assert.deepEqual(loaded, [banks[1].id]);
      } else assert.deepEqual(loaded, []);
      browser.dispose();
    } finally {
      if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
      if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
    }
  }
});

const sfzReadId = 'd'.repeat(24);
const sfzRequest = { id: 'a'.repeat(24), relativePath: 'sample.wav', maxBytes: 1024 * 1024 };
function sfzFileHost(bytes, calls, override = () => undefined) {
  return async serialized => {
    const call = JSON.parse(serialized);
    calls.push(call);
    const custom = override(call);
    if (custom !== undefined) return custom;
    if (call.type === 'sfz/openRead') return { ok: true, data: { readId: sfzReadId, size: bytes.length } };
    if (call.type === 'sfz/readChunk') {
      const { offset, length } = call.payload;
      return { ok: true, data: { base64: Buffer.from(bytes.subarray(offset, offset + length)).toString('base64') } };
    }
    return { ok: true, data: true };
  };
}

test('SFZ reads return exact Uint8Array data across bounded native chunks and close the handle', async () => {
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  const calls = [];
  const context = await bootstrap(sfzFileHost(bytes, calls));
  const result = await context.window.electronAPI.sfzLibraryV1.readRelative(sfzRequest);
  assert.equal(result.ok, true);
  assert.ok(result.data instanceof Uint8Array);
  assert.deepEqual(result.data, bytes);
  assert.deepEqual(calls.filter(call => call.type === 'sfz/readChunk').map(call => call.payload), [
    { readId: sfzReadId, offset: 0, length: 196608 },
    { readId: sfzReadId, offset: 196608, length: 196608 },
    { readId: sfzReadId, offset: 393216, length: 6784 }
  ]);
  assert.equal(calls.at(-1).type, 'sfz/closeRead');
});

test('SoundFont metadata skips audio probing and range reads stay tied to the opened source revision', async () => {
  const revision = 'c'.repeat(64);
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  const request = { id: sfzRequest.id, relativePath: 'bank.sf2' };
  const calls = [];
  const context = await bootstrap(sfzFileHost(bytes, calls, ({ type, payload }) => {
    if (type !== 'sfz/openRead') return undefined;
    if (payload.revision && payload.revision !== revision) return { ok: false, code: 'source-changed' };
    return { ok: true, data: { readId: sfzReadId, size: bytes.length, revision } };
  }));
  const bridge = context.window.electronAPI.sfzLibraryV1;
  const stat = await bridge.statRelative(request);
  assert.deepEqual({ ...stat.data }, { size: bytes.length, revision });
  assert.deepEqual(calls.map(call => call.type), ['sfz/openRead', 'sfz/closeRead']);
  calls.length = 0;
  const range = await bridge.readRelativeRange({ ...request, offset: 3, length: bytes.length - 3, revision });
  assert.equal(range.data.revision, revision);
  assert.deepEqual(range.data.bytes, bytes.subarray(3));
  assert.equal(calls[0].payload.revision, revision);
  assert.deepEqual(calls.filter(call => call.type === 'sfz/readChunk').map(call => call.payload.offset), [3, 196611, 393219]);
  assert.equal(calls.at(-1).type, 'sfz/closeRead');
  calls.length = 0;
  const stale = await bridge.readRelativeRange({ ...request, offset: 0, length: 4, revision: 'f'.repeat(64) });
  assert.equal(stale.code, 'source-changed');
  assert.deepEqual(calls.map(call => call.type), ['sfz/openRead']);
});

test('the generated SFZ bank reserves full pages for uneven PCM16 and floating-point samples', async () => {
  const { parseSfz } = await assetModule('js/sfz/parser.js');
  const { prepareStreamedSfzBank } = await assetModule('js/sfz/streamed-bank.js');
  const { attachSfzSampleStreamWorker } = await assetModule('js/sfz/sample-stream-worker.js');
  const { SFZ_SAMPLE_PAGE_FRAMES } = await assetModule('js/sfz/sample-stream.js');
  const makeWaveReader = (name, frames) => {
    const bytes = new Uint8Array(44 + frames * 2);
    const view = new DataView(bytes.buffer);
    const ascii = (offset, text) => bytes.set(new TextEncoder().encode(text), offset);
    ascii(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); ascii(8, 'WAVE');
    ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, 48000, true); view.setUint32(28, 96000, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, 'data');
    view.setUint32(40, frames * 2, true);
    return { size: bytes.length, revision: name, async readRange(offset, length) { return bytes.slice(offset, offset + length); } };
  };
  const readers = new Map([['long.wav', makeWaveReader('long', 17 * SFZ_SAMPLE_PAGE_FRAMES)],
    ['short.wav', makeWaveReader('short', 1)]]);
  const parsed = await parseSfz({ selectedPath: 'mixed.sfz', hasSample: name => readers.has(name),
    readText: async () => '<region> sample=long.wav load_mode=1 key=60 <region> sample=short.wav load_mode=0 key=61' });
  const workerFactory = () => {
    const worker = { postMessage: data => queueMicrotask(() => endpoint.onmessage({ data })), terminate() {} };
    const endpoint = { postMessage: data => queueMicrotask(() => worker.onmessage({ data })) };
    attachSfzSampleStreamWorker(endpoint);
    return worker;
  };
  const { descriptor } = await prepareStreamedSfzBank({ id: 'a'.repeat(24), parsed, maxBytes: 32 * 1024 * 1024,
    createSampleReader: name => readers.get(name) }, { workerFactory, persistentCache: null });
  const header = new Uint32Array(descriptor.payload, 32);
  assert.equal(header[1], 10, 'both storage formats use the native mixed-layout bank');
  assert.ok(header[16] >= 17, 'the packed cache admits the complete long sample');
  assert.ok(header[14] - header[16] >= 1, 'the floating cache admits the complete short sample');
});

test('SFZ reads preserve missing and size-limit results and bound malformed/native failures', async () => {
  for (const scenario of ['missing', 'too-large', 'failure', 'malformed', 'thrown', 'invalid-size']) {
    const calls = [];
    const context = await bootstrap(sfzFileHost(new Uint8Array(12), calls, call => {
      if (call.type === 'sfz/openRead') {
        if (scenario === 'missing') return { ok: true, data: null };
        if (scenario === 'too-large') return { ok: false, code: 'too-large', error: 'Private path' };
        if (scenario === 'invalid-size') return { ok: true, data: { readId: sfzReadId, size: -1 } };
      }
      if (call.type === 'sfz/readChunk') {
        if (scenario === 'failure') return { ok: false, code: 'storage-failed', error: 'Private path' };
        if (scenario === 'malformed') return { ok: true, data: { base64: 'AQ==' } };
        if (scenario === 'thrown') throw new Error('Private transport error');
      }
    }));
    const result = await context.window.electronAPI.sfzLibraryV1.readRelative(sfzRequest);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), scenario === 'missing' ? { ok: true, data: null } :
      { ok: false, code: scenario === 'too-large' ? 'too-large' : 'storage-failed' });
    assert.equal(calls.filter(call => call.type === 'sfz/closeRead').length,
      ['missing', 'too-large'].includes(scenario) ? 0 : 1);
  }
});

test('SFZ concurrent reads and probes close each job before opening another and recover after failure', async () => {
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  const calls = [];
  let active = 0;
  let maximumActive = 0;
  let opened = 0;
  const context = await bootstrap(sfzFileHost(bytes, calls, call => {
    if (call.type === 'sfz/openRead') {
      active++;
      maximumActive = Math.max(maximumActive, active);
      opened++;
      assert.ok(active <= 16, 'native read-session capacity exceeded');
    }
    if (call.type === 'sfz/readChunk' && opened === 9) {
      return { ok: false, code: 'storage-failed' };
    }
    if (call.type === 'sfz/closeRead') active--;
  }));
  const bridge = context.window.electronAPI.sfzLibraryV1;
  const results = await Promise.all(Array.from({ length: 40 }, (_, index) =>
    index % 2 ? bridge.statRelative(sfzRequest) : bridge.readRelative(sfzRequest)));
  assert.equal(results.filter(result => result.ok).length, 39);
  assert.deepEqual(JSON.parse(JSON.stringify(results[8])), { ok: false, code: 'storage-failed' });
  assert.equal(maximumActive, 1);
  assert.equal(active, 0);
  assert.equal(calls.filter(call => call.type === 'sfz/closeRead').length, 40);
  assert.deepEqual(results.at(-2).data, bytes, 'a failed job must not poison subsequent reads');
});

test('more than sixteen concurrent native SFZ bank preparations share bounded read sessions', async () => {
  const { NativeSfzLibraryService } = await assetModule('js/sfz/native-service.js');
  const banks = Array.from({ length: 20 }, (_, index) => ({
    id: index.toString(16).padStart(24, '0'), name: `Instrument ${index}`, selectedPath: `instrument-${index}.sfz`
  }));
  const definition = new TextEncoder().encode('<region> sample=tone.wav key=60');
  const wav = Buffer.alloc(44 + 16);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16, 40);
  let admitted = null;
  let maximumActive = 0;
  let opened = 0;
  let closed = 0;
  const context = await bootstrap(async serialized => {
    const { type, payload } = JSON.parse(serialized);
    if (type === 'sfz/list') return { ok: true, data: banks };
    if (type === 'sfz/openRead') {
      maximumActive = Math.max(maximumActive, admitted ? 2 : 1);
      assert.equal(admitted, null, 'another bank preparation still owns a read session');
      admitted = payload.relativePath === 'tone.wav' ? wav : definition;
      opened++;
      return { ok: true, data: { readId: sfzReadId, size: admitted.length } };
    }
    if (type === 'sfz/readChunk') {
      const { offset, length } = payload;
      return { ok: true, data: { base64: Buffer.from(admitted.subarray(offset, offset + length)).toString('base64') } };
    }
    if (type === 'sfz/closeRead') {
      admitted = null;
      closed++;
      return { ok: true, data: true };
    }
    throw new Error(`Unexpected fixture operation: ${type}`);
  });
  const service = new NativeSfzLibraryService(context.window.electronAPI.sfzLibraryV1);
  const prepared = await Promise.all(banks.map(bank => service.prepare(bank.id, {
    decode: async (_bytes, sampleRate) => ({ sampleRate, channels: [new Float32Array(8)] })
  })));
  assert.ok(prepared.every(bank => bank.regionCount === 1 && bank.descriptor.payload instanceof ArrayBuffer));
  assert.equal(opened, 60, 'each bank reads its definition, probes its sample, then reads the sample');
  assert.equal(closed, opened);
  assert.equal(maximumActive, 1);
  assert.equal(admitted, null);
});

test('SFZ stat probes upstream WAV headers past JUNK chunks without reading sample data', async () => {
  const bytes = new Uint8Array(300000);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, value) => bytes.set(new TextEncoder().encode(value), offset);
  ascii(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); ascii(8, 'WAVE');
  ascii(12, 'JUNK'); view.setUint32(16, 200000, true);
  const fmt = 200020;
  ascii(fmt, 'fmt '); view.setUint32(fmt + 4, 16, true); view.setUint16(fmt + 8, 1, true);
  view.setUint16(fmt + 10, 2, true); view.setUint32(fmt + 12, 48000, true);
  view.setUint16(fmt + 20, 4, true); view.setUint16(fmt + 22, 16, true);
  ascii(fmt + 24, 'data'); view.setUint32(fmt + 28, 256 * 4, true);
  const calls = [];
  const context = await bootstrap(sfzFileHost(bytes, calls));
  const result = await context.window.electronAPI.sfzLibraryV1.statRelative(sfzRequest);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    ok: true, data: { size: bytes.length, channels: 2, sampleRate: 48000, frames: 256 }
  });
  assert.equal(calls[0].payload.maxBytes, 1024 * 1024 * 1024);
  assert.ok(calls.filter(call => call.type === 'sfz/readChunk').every(call => call.payload.length <= 16));
  assert.equal(calls.at(-1).type, 'sfz/closeRead');
});

test('native SFZ preparation resolves ARIA bank definitions passed through the bridge', async () => {
  const { NativeSfzLibraryService } = await assetModule('js/sfz/native-service.js');
  const entry = { id: 'e'.repeat(24), name: 'ARIA tone', selectedPath: 'program.sfz',
    bankPaths: ['instrument.bank.xml'], importedAt: '2026-10-15T00:00:00Z' };
  const files = new Map([
    ['program.sfz', new TextEncoder().encode('<region> sample=$tone key=60')],
    ['instrument.bank.xml', new TextEncoder().encode(
      '<AriaBank><AriaElement path="program.sfz"/><Define name="$tone" value="*sine"/></AriaBank>')]
  ]);
  const reads = [];
  let current;
  const context = await bootstrap(async serialized => {
    const { type, payload } = JSON.parse(serialized);
    if (type === 'sfz/list') return { ok: true, data: [entry] };
    if (type === 'sfz/openRead') {
      reads.push(payload.relativePath);
      current = files.get(payload.relativePath);
      return { ok: true, data: current ? { readId: sfzReadId, size: current.length } : null };
    }
    if (type === 'sfz/readChunk') return { ok: true, data: {
      base64: Buffer.from(current.subarray(payload.offset, payload.offset + payload.length)).toString('base64') } };
    if (type === 'sfz/closeRead') return { ok: true };
    throw new Error(`Unexpected ARIA operation ${type}`);
  });
  const service = new NativeSfzLibraryService(context.window.electronAPI.sfzLibraryV1);
  assert.equal((await service.list())[0].importedAt, entry.importedAt);
  const prepared = await service.prepare(entry.id);
  assert.equal(prepared.regionCount, 1);
  assert.ok(prepared.descriptor.payload instanceof ArrayBuffer);
  assert.deepEqual(reads, ['program.sfz', 'instrument.bank.xml']);
});

test('bundled tour teaches DAW workflows, persists first run and supports manual reopening', async () => {
  const { OnboardingTour, TOUR_STEPS, shouldAutoStart } = await assetModule('js/ui/onboarding-tour.js');
  const context = await bootstrap(async () => ({ ok: true }));
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: context.document, window: context.window });
  Object.assign(context.window, { innerWidth: 1000, innerHeight: 800 });
  context.document.createElement = tag => Object.assign(new Element(tag), {
    style: {}, getBoundingClientRect: () => ({ width: 300, height: 200 })
  });
  const targetRect = { left: 24, top: 48, bottom: 80, width: 100, height: 32 };
  const targets = new Map(TOUR_STEPS.filter(step => step.target).map(step => [step.target,
    Object.assign(new Element('button'), { scrollIntoView() {},
      getClientRects: () => [targetRect], getBoundingClientRect: () => targetRect })]));
  context.document.querySelector = selector => targets.get(selector);
  const locale = vm.runInNewContext(`(${await assetText('js/locales/en.json5')})`);
  const saved = [];
  const manager = { layoutMode: { isMobile: false, onChange() {} },
    pluginListManager: { collapseManager: { isCollapsed: false } },
    t: key => locale[key] || key };
  const tour = new OnboardingTour(manager, { saveConfig: async (_electron, config) => saved.push(config) });
  try {
    assert.equal(shouldAutoStart({ initialized: true }), true);
    assert.equal(shouldAutoStart({ initialized: true, hasSavedPipelineState: true }), false);
    tour.start();
    await Promise.resolve();
    assert.equal(saved[0].onboardingTourShown, true);
    assert.equal(shouldAutoStart({ initialized: true, config: saved[0] }), false);
    for (const [index, step] of TOUR_STEPS.entries()) {
      tour.showStep(index);
      assert.equal(tour.root.attributes.get('data-step'), step.id);
      assert.ok(!/Open music|Music Library|Audio Configuration|What's this app/.test(tour.body.textContent));
      if (step.id === 'sound') {
        assert.equal(step.target, '#pipeline');
        assert.match(tour.body.textContent, /DAW/);
      }
      if (step.id === 'views') assert.equal(step.target, '#visualizerButton');
      if (step.id === 'help') assert.match(tour.body.textContent, /Settings.*Help/);
    }
    tour.end(true);
    const source = await assetText('js/ui-manager.js');
    const manual = source.match(/    async startOnboardingTour\(\) \{[\s\S]*?\n    \}/)[0];
    const Navigation = vm.runInNewContext(`(class { ${manual} })`);
    const navigation = Object.assign(new Navigation(), { localizationReady: Promise.resolve(),
      showEffectPipelineView: async () => true, onboardingTour: tour });
    assert.equal(await navigation.startOnboardingTour(), true);
    assert.equal(tour.isActive, true);
    assert.equal(tour.stepIndex, 0);
  } finally {
    tour.end(true);
    if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
  }
});

test('SFZ stat uses upstream AIFF and FLAC metadata and handles short or missing files', async () => {
  // Match the compact header fixtures used by the upstream native SFZ tests.
  const flac = Buffer.alloc(42);
  flac.write('fLaC'); flac[4] = 0x80; flac[7] = 34;
  flac.writeBigUInt64BE((48000n << 44n) | (1n << 41n) | 96000n, 18);
  const aiff = Buffer.alloc(38);
  aiff.write('FORM'); aiff.write('AIFF', 8); aiff.write('COMM', 12);
  aiff.writeUInt32BE(18, 16); aiff.writeUInt16BE(1, 20); aiff.writeUInt32BE(128, 22);
  aiff.writeUInt16BE(16, 26); aiff.writeUInt16BE(16398, 28); aiff.writeUInt32BE(0xac440000, 30);
  for (const [bytes, metadata] of [
    [flac, { channels: 2, frames: 96000, sampleRate: 48000 }],
    [aiff, { channels: 1, frames: 128, sampleRate: 44100 }],
    [new Uint8Array(5), {}]
  ]) {
    const calls = [];
    const context = await bootstrap(sfzFileHost(bytes, calls));
    const result = await context.window.electronAPI.sfzLibraryV1.statRelative(sfzRequest);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true, data: { size: bytes.length, ...metadata } });
    assert.equal(calls.at(-1).type, 'sfz/closeRead');
  }
  const context = await bootstrap(async () => ({ ok: true, data: null }));
  assert.deepEqual(JSON.parse(JSON.stringify(await context.window.electronAPI.sfzLibraryV1.statRelative(sfzRequest))),
    { ok: true, data: null });
});

async function bundledZip() {
  const module = { exports: {} };
  const run = vm.runInThisContext(`(function(module,exports,require){${await assetText('js/vendor/jszip-3.10.2.min.js')}\n})`);
  run(module, module.exports, createRequire(import.meta.url));
  assert.equal(module.exports.version, '3.10.2');
  return module.exports;
}

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = new Map();
    this.dataset = {};
    this.attributes = new Map();
    this.value = '';
    this._classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => this._classes.add(name)),
      remove: (...names) => names.forEach(name => this._classes.delete(name)),
      contains: name => this._classes.has(name),
      toggle: (name, on = !this._classes.has(name)) => {
        if (on) this._classes.add(name); else this._classes.delete(name);
      }
    };
  }
  set className(value) { this._classes = new Set(value.split(/\s+/)); }
  get className() { return [...this._classes].join(' '); }
  set textContent(value) {
    this._text = value;
    if (value === '') this.children = [];
  }
  get textContent() { return this._text || ''; }
  appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
  append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this);
  }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  addEventListener(type, callback) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), callback]);
  }
  removeEventListener(type, callback) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(listener => listener !== callback));
  }
  async dispatch(type) {
    for (const callback of this.listeners.get(type) || []) {
      await callback({ target: this, currentTarget: this, preventDefault() {} });
    }
  }
  click() { return this.dispatch('click'); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  querySelectorAll() { return []; }
  focus() { globalThis.document.activeElement = this; }
}

const flatten = node => [node, ...node.children.flatMap(flatten)];
const byClass = (node, name) => flatten(node).find(item => item.classList.contains(name));

function diagnosticDialogFixture() {
  const body = new Element('body');
  const document = {
    body,
    createElement: tag => Object.assign(new Element(tag), { focus() { document.activeElement = this; } }),
    getElementById: id => flatten(body).find(element => element.id === id)
  };
  const button = label => flatten(body).find(element => element.tagName === 'BUTTON' && element.textContent === label);
  const invocations = [];
  const activeTimers = new Set();
  const win = Object.assign(new Element('window'), {
    document,
    setInterval(callback) { invocations.push(callback); activeTimers.add(callback); return callback; },
    clearInterval(timer) { activeTimers.delete(timer); }
  });
  return { win, body, button, invocations, activeTimers };
}

test('closing Diagnostics during collection never starts refresh or saves a report', async t => {
  const { openDiagnosticDialog } = await assetModule('js/diagnostics/diagnostic-dialog.js');
  const log = t.mock.method(console, 'error', () => {});
  for (const collectionFails of [false, true]) {
    const { win, body, button, invocations } = diagnosticDialogFixture();
    const origin = win.document.createElement('button');
    origin.focus();
    const initial = Promise.withResolvers();
    const opening = openDiagnosticDialog({ win, collect: () => initial.promise,
      save: () => assert.fail('Closing the dialog must never save a diagnostic file') });
    assert.equal(button('Save').disabled, true);
    await button('Close').click();
    assert.equal(win.document.activeElement, origin);
    assert.equal(body.children.length, 0);
    if (collectionFails) initial.reject(new Error('The collector has stopped'));
    else initial.resolve({ summary: 'Host status', text: 'Report contents' });
    await opening;
    assert.equal(invocations.length, 0);
  }
  assert.equal(log.mock.callCount(), 0);
});

test('Diagnostics keeps the preview stable during refresh and handles save cancellation', async () => {
  const { openDiagnosticDialog } = await assetModule('js/diagnostics/diagnostic-dialog.js');
  const { win, body, button, invocations, activeTimers } = diagnosticDialogFixture();
  const file = { name: 'mixwright-diagnostics.txt', summary: 'Host status', text: 'Report contents' };
  let collects = 0;
  const attemptedSaves = [];
  await openDiagnosticDialog({ win,
    collect: async () => (++collects === 1 ? file : { summary: 'Updated status', text: 'A newer report' }),
    save: async snapshot => { attemptedSaves.push(snapshot); return null; }
  });
  const preview = flatten(body).find(element => element.tagName === 'PRE');
  assert.equal(preview.textContent, file.text);
  assert.equal(byClass(body, 'diagnostic-summary').textContent, file.summary);
  assert.equal(attemptedSaves.length, 0);
  await invocations[0]();
  assert.equal(byClass(body, 'diagnostic-summary').textContent, 'Updated status');
  assert.equal(preview.textContent, file.text);
  await button('Save').click();
  assert.deepEqual(attemptedSaves, [file]);
  assert.equal(byClass(body, 'backup-restore-status').textContent, '');
  assert.equal(button('Save').disabled, false);
  await button('Close').click();
  assert.equal(activeTimers.size, 0);
});

test('Diagnostics reports a collection failure before offering file export', async t => {
  const { openDiagnosticDialog } = await assetModule('js/diagnostics/diagnostic-dialog.js');
  const { win, body, button, invocations } = diagnosticDialogFixture();
  t.mock.method(console, 'error', () => {});
  await openDiagnosticDialog({ win, collect: async () => { throw new Error('Collector not available'); },
    save: () => assert.fail('Collection failed before a file was available') });
  assert.match(byClass(body, 'diagnostic-summary').textContent, /could not be collected/i);
  assert.equal(button('Save').disabled, true);
  assert.equal(invocations.length, 0);
});

test('effect counts follow the current language when listing, searching, and clearing search', async () => {
  const { PluginListManager } = await assetModule('js/ui/plugin-list-manager.js');
  const { SearchManager } = await assetModule('js/ui/plugin-list/search-manager.js');
  class PluginListElement extends Element {
    style = {};
    dataset = {};
    get childNodes() { return this.children; }
    querySelectorAll(selector) {
      return this.children.flatMap(flatten).filter(item => selector.startsWith('.')
        ? item.classList.contains(selector.slice(1))
        : selector.startsWith('#') ? item.id === selector.slice(1) : item.tagName === selector.toUpperCase());
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  }
  const makeElement = tag => new PluginListElement(tag);
  const document = { createElement: makeElement,
    createTextNode: text => Object.assign(makeElement('text'), { textContent: text }) };
  const pluginList = makeElement('div');
  const list = Object.assign(Object.create(PluginListManager.prototype), {
    pluginManager: {
      effectCategories: { Test: { plugins: ['Gain', 'Delay'] } },
      pluginClasses: Object.fromEntries(['Gain', 'Delay'].map(name => [name,
        class { name = name; cleanup() {} }]))
    },
    pluginList,
    collapseManager: { collapsedCategories: {}, updateCategoryVisibility() {} },
    createPluginItem(plugin) {
      const item = makeElement('div');
      item.className = 'plugin-item';
      item.appendChild(document.createTextNode(plugin.name));
      return item;
    }
  });
  const search = Object.assign(Object.create(SearchManager.prototype), { pluginList, pluginListManager: list });
  const window = {};
  const previous = { document: globalThis.document, window: globalThis.window };
  const count = () => pluginList.querySelector('#effectCount').textContent;
  try {
    Object.assign(globalThis, { document, window });
    list.initPluginList();
    assert.equal(count(), '2 effects available');
    search.filterPlugins('Gain');
    assert.equal(count(), '1 effects found');

    for (const [language, available, found] of [
      ['ja', '2種類のエフェクトが利用可能', '1種類のエフェクトが見つかりました'],
      ['fr', '2 effets disponibles', '1 effets trouvés']
    ]) {
      const locale = vm.runInNewContext(`(${await assetText(`js/locales/${language}.json5`)})`);
      window.uiManager = { t: (key, { count }) => locale[key]?.replace('{count}', count) || key };
      list.initPluginList();
      assert.equal(count(), available);
      search.filterPlugins('Gain');
      assert.equal(count(), found);
      search.filterPlugins('');
      assert.equal(count(), available);
    }
  } finally {
    Object.assign(globalThis, previous);
  }
});

const until = async predicate => {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'UI operation did not complete');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
};

async function bootstrap(hostMessage) {
  const document = Object.assign(new Element('document'), {
    documentElement: new Element('html'),
    head: new Element('head'), body: new Element('body'),
    createElement: tag => new Element(tag),
    createTextNode: text => Object.assign(new Element('text'), { textContent: text }),
    getElementById: () => null
  });
  const window = Object.assign(new Element('window'), { vst_hostMessage: hostMessage });
  const context = { document, window, navigator: { platform: 'Win32', userAgent: 'WebView' },
    URL, Uint8Array, Blob, DOMException, btoa, atob, console, setTimeout, clearTimeout };
  vm.runInNewContext(await assetText('vst-bootstrap.js'), context, {
    filename: path.join(assets, 'vst-bootstrap.js'),
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  });
  return context;
}

test('Diagnostics copies the displayed report and closes back to the Settings button', async t => {
  const { StateManager } = await assetModule('js/ui/state-manager.js');
  const { UIManager } = await assetModule('js/ui-manager.js');
  const { UIEventHandler } = await assetModule('js/ui/pipeline/ui-event-handler.js');
  const { VisualizerView } = await assetModule('js/visualizer/visualizer-view.js');
  const context = await bootstrap(async () => ({ ok: true, version: '1.0', sampleRate: 48000, channels: 2 }));
  const { document, window } = context;
  window.document = document;
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document, window });
  t.after(() => Object.assign(globalThis, previous));

  const header = document.body.appendChild(new Element('header'));
  const settingsMenuButton = header.appendChild(Object.assign(new Element('button'), { id: 'settingsMenuButton' }));
  const settingsMenu = header.appendChild(Object.assign(new Element('div'), { id: 'settingsMenu' }));
  const diagnosticsButton = settingsMenu.appendChild(Object.assign(new Element('button'), { id: 'diagnosticsSettingsButton' }));
  document.getElementById = id => flatten(document.body).find(element => element.id === id);
  document.querySelector = selector => selector === '.header-buttons' ? header : null;
  header.querySelector = () => null;
  header.insertBefore = node => header.appendChild(node);
  document.createElement = tag => Object.assign(new Element(tag), {
    style: {}, select() {}, querySelector: () => ({ style: {} })
  });
  document.body.removeChild = node => node.remove();
  const copied = [];
  document.execCommand = command => {
    assert.equal(command, 'copy');
    copied.push(document.activeElement.value);
    return true;
  };
  context.MutationObserver = class { observe() {} };
  window.setInterval = () => 1;
  window.clearInterval = () => {};
  window.uiManager = {
    stateManager: Object.assign(Object.create(StateManager.prototype), { settingsMenu, settingsMenuButton })
  };
  await document.dispatch('DOMContentLoaded');

  settingsMenu.classList.add('show');
  diagnosticsButton.focus();
  await diagnosticsButton.click();
  assert.equal(settingsMenu.classList.contains('show'), false);
  const button = label => flatten(document.body).find(element => element.tagName === 'BUTTON' && element.textContent === label);
  await until(() => button('Copy')?.disabled === false);
  const preview = flatten(document.body).find(element => element.tagName === 'PRE');
  assert.match(preview.textContent, /Mixwright 1\.0/);
  await button('Copy').click();
  assert.deepEqual(copied, [preview.textContent]);
  assert.equal(byClass(document.body, 'backup-restore-status').textContent, 'Copied');

  document.execCommand = () => false;
  await button('Copy').click();
  assert.equal(preview.parentNode.open, true);
  assert.match(byClass(document.body, 'backup-restore-status').textContent, /copy them manually/);
  const pipelineCopy = t.mock.fn();
  UIEventHandler.prototype.initKeyboardEvents.call({
    clipboardManager: { copySelectedPluginsToClipboard: pipelineCopy }
  });
  UIManager.prototype.initKeyboardShortcuts.call({ isDoubleBlindActive: () => false });
  const visualizer = Object.assign(Object.create(VisualizerView.prototype), {
    root: new Element('div'), editor: { open: true, selection: new Set([1]), copySelected: t.mock.fn() }
  });
  document.addEventListener('keydown', event => visualizer.onEditKeyDown(event));
  document.addEventListener('paste', event => { if (visualizer.acceptsPaste(event)) event.preventDefault(); });
  const dispatch = (type, fields) => {
    const event = { type, target: document.activeElement, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
      stopImmediatePropagation() { this.stopped = true; }, ...fields };
    for (const listener of [...(window.listeners.get(type) || []), ...document.listeners.get(type)]) {
      listener(event);
      if (event.stopped) break;
    }
    return event.defaultPrevented;
  };
  document.body.focus();
  assert.equal(dispatch('keydown', { key: 'c', ctrlKey: true }), false);
  assert.equal(dispatch('keydown', { key: 'c', metaKey: true, target: preview }), false);
  assert.equal(pipelineCopy.mock.callCount(), 0);
  assert.equal(dispatch('keydown', { key: 'Delete' }), false);
  assert.equal(dispatch('keydown', { key: 't' }), false);
  assert.equal(dispatch('paste', { clipboardData: { getData: () => 'paste' } }), false);
  document.body.classList.add('view-visualizer');
  assert.equal(dispatch('keydown', { key: 'c', ctrlKey: true }), false);
  assert.equal(visualizer.editor.copySelected.mock.callCount(), 0);
  assert.equal(dispatch('keydown', { key: 'Delete' }), false);
  assert.equal(dispatch('paste', { clipboardData: { getData: () => 'paste' } }), false);
  assert.equal(dispatch('keydown', { key: 'Tab' }), true);
  assert.equal(document.activeElement, byClass(document.body, 'diagnostic-summary'));
  assert.equal(dispatch('keydown', { key: 'Tab', shiftKey: true }), true);
  assert.equal(document.activeElement, button('Close'));
  const navigation = [];
  document.addEventListener('keydown', event => navigation.push(event.key));
  for (const key of ['ArrowDown', 'Enter']) assert.equal(dispatch('keydown', { key }), false);
  assert.equal(dispatch('keydown', { key: ' ' }), false);
  document.body.focus();
  assert.equal(dispatch('keydown', { key: 'Spacebar', shiftKey: true }), false);
  assert.deepEqual(navigation, ['ArrowDown', 'Enter', ' ', 'Spacebar']);
  assert.equal(dispatch('keydown', { key: 'Escape' }), true);
  assert.equal(document.activeElement, settingsMenuButton);
  document.body.focus();
  assert.equal(dispatch('keydown', { key: 'c', ctrlKey: true }), true);
  assert.equal(visualizer.editor.copySelected.mock.callCount(), 1);
  document.body.classList.remove('view-visualizer');
  assert.equal(dispatch('keydown', { key: 'c', ctrlKey: true }), true);
  assert.equal(pipelineCopy.mock.callCount(), 1);
});

test('Room EQ imports the original measurement and rejects corrected exports before storage or selection', async t => {
  const { default: storage } = await assetModule('features/measurement/dataStorage.js');
  const stored = [];
  t.mock.method(storage, 'initialize', async () => {});
  t.mock.method(storage, 'addMeasurement', async measurement => {
    stored.push(measurement);
    return measurement.id;
  });
  t.mock.method(storage, 'getMeasurementById', id => stored.find(measurement => measurement.id === id));
  const { window } = await bootstrap(async () => ({ ok: true }));
  window.RoomEqPlugin = class {
    async _refreshMeasurements() {}
    async _renderMeasurement() {}
    setParameters({ ms }) { this.measurementId = ms; }
  };
  const plugin = new window.RoomEqPlugin();
  window.audioManager = { pipelineA: [plugin] };
  const measurement = { name: 'Original', sampleRate: 48000,
    points: [{ pointId: 0, frequencyResponse: [[20, -1], [1000, 0]] }] };
  const { importText } = window.__effetuneMeasurementImport;
  const id = await importText(JSON.stringify(measurement), plugin);
  assert.equal(plugin.measurementId, id);
  await assert.rejects(importText(JSON.stringify({ ...measurement, name: 'Corrected',
    effectPipeline: { pluginNames: ['Room EQ'] } }), plugin), /Export the original measurement/);
  await assert.rejects(importText(JSON.stringify({ name: 'Speaker model', points: [] }), plugin),
    /frequency response measurement/);
  window.SpeakerDistortionCorrectionPlugin = class {};
  const distortion = new window.SpeakerDistortionCorrectionPlugin();
  await assert.rejects(importText(JSON.stringify(measurement), distortion), /speaker distortion measurement/);
  await assert.rejects(importText(JSON.stringify({ name: 'Damaged model', points: [], speakerModel: {} }), distortion),
    /speaker distortion measurement/);
  assert.equal(plugin.measurementId, id);
  assert.deepEqual(stored.map(entry => entry.name), ['Original']);
});

test('Room Tuning Reverb prepares saved room presets without room generation controls', async t => {
  const script = 'plugins/reverb/room_tuning_reverb.js';
  const { applySerializedState, getSerializablePluginStateShort } =
    await assetModule('js/utils/serialization-utils.js');
  const { references } = await assetModule('js/user-data-backup/portable.js');
  const { emitPreparedIr } = await assetModule('js/ir-library/ir-preparation.js');
  const { bindNumberInput } = await assetModule('js/ui/range-fill.js');
  const saved = { nm: 'Room Tuning Reverb', ir: '123456789abcdef012345678', roomName: 'Studio', roomLayout: 'plan',
    dw: -6, de: false, dl: -3, pd: 20 };
  const reads = [];
  const window = {
    location: { protocol: 'https:' },
    irLibraryService: {
      async resolveDecodedPcm(id, sampleRate, { roomTuningOriginal }) {
        reads.push({ id, sampleRate, roomTuningOriginal });
        return { sampleRate, channels: [Float32Array.of(0, 1, 0, 0), Float32Array.of(0, 0.5, 0, 0)] };
      }
    }
  };
  const document = {
    createElement: tag => Object.assign(new Element(tag), {
      style: {},
      querySelectorAll(selector) { return flatten(this).filter(node => node.tagName.toLowerCase() === selector); }
    })
  };
  const previous = { window: globalThis.window, Worker: globalThis.Worker };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.window = window;
  globalThis.Worker = class extends EventTarget {
    postMessage({ id, request }) {
      this.dispatchEvent(new MessageEvent('message', { data: { id, result: emitPreparedIr(request) } }));
    }
    terminate() {}
  };
  const context = vm.createContext({ window, document, console, clearTimeout, ArrayBuffer,
    bindEffeTuneNumberInput: bindNumberInput,
    MutationObserver: class { observe() {} disconnect() {} } });
  vm.runInContext(await assetText('plugins/plugin-base.js'), context);
  vm.runInContext(await assetText(script), context, {
    filename: path.join(assets, script), importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  });
  const plugin = new window.RoomTuningReverbPlugin();
  const editor = plugin.createUI();
  assert.deepEqual(flatten(editor).filter(node => node.tagName === 'LABEL').map(node => node.textContent),
    ['Wet Level (dB):', 'Dry:', 'Dry Level (dB):', 'Pre Delay (ms):']);
  assert.equal(flatten(editor).some(node => node.tagName === 'SELECT' || node.tagName === 'BUTTON'), false);
  const status = byClass(editor, 'ir-reverb-status');
  assert.match(status.textContent, /Settings > Backup \/ Restore.*EffeTune preset with its impulse response/);
  const [{ id, kind, required }] = references({ kind: 'pipeline', data: { plugins: [saved] } });
  assert.deepEqual({ id, kind, required }, { id: saved.ir, kind: 'ir', required: true });

  applySerializedState(plugin, saved);
  await until(() => plugin.getWasmAssets().has(0) || plugin.roomIrStatus.state === 'error');
  assert.deepEqual(reads, [{ id: saved.ir, sampleRate: 48000, roomTuningOriginal: true }]);
  const descriptor = plugin.getWasmAssets().get(0);
  assert.ok(descriptor?.payload.byteLength > 0, `Saved IR preparation failed: ${status.textContent}`);
  plugin.onWasmAssetState(0, 3, plugin.getWasmAssetOperationRevision(0));
  assert.equal(status.textContent, 'Active: Plan · Studio');
  const serialized = getSerializablePluginStateShort(plugin);
  for (const [key, value] of Object.entries(saved)) assert.equal(serialized[key], value, key);
  assert.ok(editor.children[2].querySelectorAll('input').every(input => input.disabled));
});

test('bundled ElectronIntegration constructs with the VST subscription surface', async () => {
  const context = await bootstrap(async () => ({ ok: true }));
  const source = (await assetText('js/electron-integration.js'))
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replaceAll('export ', '');
  vm.runInNewContext(`${source}\nthis.integration = new ElectronIntegration();`, context);
  assert.equal(context.integration.isElectron, true);
  assert.equal(typeof context.window.electronAPI.onBackupRestore(() => {}), 'function');
});

test('Effects and Visualizer buttons navigate through shared upstream view transitions', async t => {
  const { UIManager } = await assetModule('js/ui-manager.js');
  const context = await bootstrap(async () => ({ ok: true }));
  const previous = globalThis.document;
  t.after(() => { globalThis.document = previous; });
  globalThis.document = context.document;
  const effects = new Element('button');
  const visualizer = new Element('button');
  context.document.getElementById = id => ({ effectPipelineButton: effects, visualizerButton: visualizer })[id];
  let visible = false;
  const navigation = Object.assign(Object.create(UIManager.prototype), {
    isDoubleBlindActive: () => false,
    hideLibraryView() {},
    visualizerView: { initialized: Promise.resolve(), layout: {},
      show() { visible = true; }, hide() { visible = false; }, updateVisibility() {} }
  });
  navigation.initOpenLibraryButton();
  await visualizer.click();
  assert.equal(visible, true);
  assert.equal(context.document.body.classList.contains('view-visualizer'), true);
  await effects.click();
  assert.equal(visible, false);
  assert.equal(context.document.body.classList.contains('view-visualizer'), false);
  assert.equal(effects.attributes.get('aria-pressed'), 'true');
});

test('VST backup export chunks binary data and cancels incomplete transfers', async () => {
  const calls = [];
  const context = await bootstrap(async serialized => {
    calls.push(JSON.parse(serialized));
    return { ok: true };
  });
  const bytes = Uint8Array.from({ length: 400000 }, (_, index) => index % 256);
  await context.window.__effetuneExportBackup(new Blob([bytes]), 'saved.effetune_backup');
  assert.equal(calls[0].type, 'backup/exportBegin');
  const chunks = calls.filter(call => call.type === 'backup/exportChunk');
  assert.deepEqual(chunks.map(chunk => chunk.payload.offset), [0, 196608, 393216]);
  assert.deepEqual(Buffer.concat(chunks.map(chunk => Buffer.from(chunk.payload.data, 'base64'))), Buffer.from(bytes));
  assert.equal(calls.at(-1).type, 'backup/exportCommit');
  context.window.vst_hostMessage = async serialized => {
    const call = JSON.parse(serialized);
    calls.push(call);
    return { ok: call.type !== 'backup/exportChunk', error: 'Write failed' };
  };
  await assert.rejects(context.window.__effetuneExportBackup(new Blob([bytes]), 'saved.effetune_backup'), /Write failed/);
  assert.equal(calls.at(-1).type, 'backup/exportCancel');
});

test('Visualizer choices match eight channels and preserve an imported wider selection', async () => {
  const { baseType } = await assetModule('js/visualizer/visualizer-3d-types.js');
  const source = await assetText('js/visualizer/visualizer-editor.js');
  const start = source.indexOf('            const channels =');
  const end = source.indexOf('\n        }', start);
  assert.ok(start >= 0 && end > start, 'Visualizer channel controls are missing');
  const create = vm.runInNewContext(`(function(item) {
    const properties = {};
    ${source.slice(start, end)}
    return channelSelect;
  })`, { baseType });
  const editor = { t: (_key, text) => text, changed() {},
    field: (_parent, _label, _kind, value, _action, options) => ({ value,
      options: options.values.map(([value]) => ({ value, disabled: false })) }) };
  const current = create.call(editor, { channel: null });
  assert.deepEqual(JSON.parse(JSON.stringify(current.options.map(option => option.value))),
    ['', 'L', 'R', '34', '56', '78', '1', '2', '3', '4', '5', '6', '7', '8']);
  const imported = { channel: '910' };
  const restored = create.call(editor, imported);
  assert.equal(restored.value, '910');
  assert.equal(restored.options.at(-1).disabled, true);
  assert.equal(imported.channel, '910');
});

test('shared Visualizer sources report readiness, decode host-rate telemetry and clear on hide/restart/dispose', async () => {
  const { AudioManager } = await assetModule('js/audio-manager.js');
  const { TelemetryHub } = await assetModule('js/audio/telemetry-hub.js');
  const { VisualizerSources } = await assetModule('js/visualizer/visualizer-sources.js');
  const context = await bootstrap(async () => ({ ok: true }));
  vm.runInNewContext(await assetText('plugins/analyzer/spectrum_analyzer.js'),
    { ...context, PluginBase: class {}, Float32Array });
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = context.document;
  globalThis.window = context.window;
  try {
    const messages = [];
    const port = { postMessage: message => messages.push(message) };
    const nativeNode = { port };
    const listeners = new Map();
    const audio = Object.assign(Object.create(AudioManager.prototype), {
      contextManager: { workletNode: nativeNode, audioContext: { sampleRate: 384000 } },
      workletNode: nativeNode, _dspCapabilitiesByNode: new Map([[nativeNode, {}]]),
      telemetryHub: new TelemetryHub({ port }),
      updateDspTelemetryRate() {}, _scheduleVisualSyncUpdate() {},
      addEventListener: (type, callback) => listeners.set(type, callback),
      removeEventListener: type => listeners.delete(type)
    });
    const sources = new VisualizerSources(audio);
    assert.equal(sources.getStatus(), 'ready');
    sources.setLayout({ items: [{ id: 'spectrum', type: 'spectrum', channel: null, params: { pt: 8 } }] });
    sources.setVisible(true);
    let descriptor = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.equal(descriptor.type, 'SpectrumAnalyzerPlugin');
    assert.ok(descriptor.params instanceof Float32Array);
    const packet = new ArrayBuffer(16 + 12 + 129 * 8);
    const view = new DataView(packet);
    view.setUint16(0, 4, true); view.setUint16(2, 1, true);
    view.setUint32(4, descriptor.tapId, true); view.setUint16(12, packet.byteLength - 16, true);
    view.setFloat32(16, 48000, true); view.setUint32(20, 129, true); view.setUint16(24, 8, true);
    for (let index = 0; index < 258; ++index) view.setFloat32(28 + index * 4, -60, true);
    audio.telemetryHub.handleMessage({ type: 'dspTelemetry', packet, bytes: packet.byteLength });
    assert.equal(sources.getFrame('spectrum').sampleRate, 48000);
    context.document.hidden = true;
    await context.document.dispatch('visibilitychange');
    assert.equal(messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources.length, 0);
    assert.equal(sources.getFrame('spectrum'), null);
    context.document.hidden = false;
    await context.document.dispatch('visibilitychange');
    const resumed = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.notEqual(resumed.tapId, descriptor.tapId);
    listeners.get('dspReady')();
    descriptor = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.notEqual(descriptor.tapId, resumed.tapId);
    const { createDefaultLayout, createItem, normalizeEffect, encodeLayoutShare, decodeLayoutShare } =
      await assetModule('js/visualizer/visualizer-model.js');
    const custom = createItem('analog-meter', 'custom-meter');
    Object.assign(custom.params, { md: 'Custom', de: 'RMS', it: 2, nr: 1000, os: 3, dc: 3 });
    custom.effects = [normalizeEffect({ type: 'edge-fade', shape: 'circle', circleWidth: 0.4 })];
    const layout = createDefaultLayout();
    layout.items = [custom];
    const restored = decodeLayoutShare(encodeLayoutShare(layout));
    assert.equal(restored.items[0].params.md, 'Custom');
    assert.equal(restored.items[0].params.dc, 3);
    assert.equal(restored.items[0].effects[0].circleWidth, 0.4);
    sources.setLayout(restored);
    const meter = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.equal(meter.type, 'AnalogMeterPlugin');
    assert.deepEqual(Array.from(meter.params), [6, 2, 5, 1.5, 1, 1000, 3]);
    restored.items[0].params.dc = 4;
    sources.setLayout(restored);
    assert.equal(messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0].tapId, meter.tapId,
      'changing the dial preserves the running native analyzer');
    restored.items[0].params.de = 'True Peak';
    sources.setLayout(restored);
    const changedMeter = messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources[0];
    assert.notEqual(changedMeter.tapId, meter.tapId);
    assert.equal(changedMeter.params[4], 3, 'the selected detector reaches the native parameter block');
    sources.setVisible(false);
    assert.equal(messages.filter(message => message.type === 'setVisualizerSources').at(-1).sources.length, 0);
    sources.dispose();
    assert.equal(audio.telemetryHub.subscribers.size, 0);
  } finally {
    if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
  }
});

test('bundled Pitch Meter scopes telemetry counters and fences to the native source', async () => {
  const { TelemetryHub } = await assetModule('js/audio/telemetry-hub.js');
  const hub = new TelemetryHub();
  const context = vm.createContext({
    window: { dspTelemetryHub: hub },
    PluginBase: class {
      constructor() { this.enabled = true; this._sectionEnabled = true; }
      registerProcessor() {}
    }
  });
  for (const file of ['note_spectrogram', 'pitch_meter']) {
    vm.runInContext(await assetText(`plugins/analyzer/${file}.js`), context);
  }
  const pitch = new context.window.PitchMeterPlugin();
  pitch.id = 42;
  assert.equal(pitch.ensureDspTelemetrySubscription(), true);
  const send = (instanceId, frameIndex, generation, timeSeconds, midi) => {
    hub.setSources({ 42: { instanceId } });
    const packet = new ArrayBuffer(16 + 44);
    const view = new DataView(packet);
    view.setUint16(0, 26, true); view.setUint16(2, 1, true);
    view.setUint32(4, 42, true); view.setUint16(12, 44, true);
    view.setFloat32(16, 48000, true); view.setFloat32(20, timeSeconds, true);
    view.setFloat32(24, 0.01, true); view.setUint32(28, frameIndex, true);
    view.setUint32(32, generation, true); view.setFloat32(36, 440, true);
    view.setFloat32(40, midi, true); view.setFloat32(44, 0, true);
    view.setFloat32(48, 0.9, true); view.setFloat32(52, -12, true);
    view.setUint16(56, 1, true);
    hub.handleMessage({ type: 'dspTelemetry', packet, bytes: packet.byteLength });
    assert.equal(hub.getStats().subscriberErrors, 0);
  };
  send(1, 100, 4, 10, 69);
  assert.equal(pitch.currentNote, 'A4');
  send(2, 0, 4, 0, 72);
  assert.equal(pitch.currentNote, 'C5', 'a replacement can restart frames in the same generation');
  assert.equal(pitch.lastFrameIndex, 0);
  assert.equal(pitch.writeColumn, 1, 'history belongs to the replacement source');
  send(2, 1, 4, 0.01, 74);
  assert.equal(pitch.currentNote, 'D5');
  send(2, 0, 4, 0, 76);
  send(2, 2, 2, 0.02, 76);
  assert.equal(pitch.currentNote, 'D5', 'same-source stale frames and generations stay rejected');
  pitch.beginTelemetryEpoch();
  assert.equal(pitch.generationFence, 4);
  assert.ok(pitch.timeFence > 0);
  send(2, 2, 4, 0, 76);
  assert.equal(pitch.currentNote, '', 'same-source frames cannot bypass the epoch fences');
  send(3, 0, 2, 0, 76);
  assert.equal(pitch.currentNote, 'E5', 'a replacement clears the previous generation and time fences');
  assert.equal(pitch.activeGeneration, 2);
  assert.equal(pitch.lastFrameIndex, 0);
  assert.equal(pitch.writeColumn, 1);
  send(3, 1, 1, 0.01, 77);
  assert.equal(pitch.currentNote, 'E5', 'older generations still fail after replacement');
  pitch.disposeDspTelemetrySubscription();
});

test('Visualizer modulation and the Rhythm Analyzer effect use the host beat on audio-only tracks', async () => {
  const { VisualizerSources } = await assetModule('js/visualizer/visualizer-sources.js');
  const beatAt = seconds => ({ quarter: 12.25 + (seconds - 20) * 2, bpm: 120 });
  let presentation = { clockSource: {}, position: 20, playing: true, speed: 1, beat: beatAt(20), beatAt };
  const audioManager = { getHostBeatPresentation: () => presentation, getTelemetryLeadSeconds: () => 0.125 };
  const sources = {
    audioManager,
    getMidiPresentation: () => null,
    modulatorKeys: { beat: true },
    modulators: { beat: { period: 0.4, phase: 0.5, correction: 0.125, lastTime: Infinity } }
  };
  const modulation = () => VisualizerSources.prototype.getModulators.call(sources).beat;
  const context = vm.createContext({
    window: { audioManager },
    performance,
    PluginBase: class { registerProcessor() {} }
  });
  vm.runInContext(await assetText('plugins/analyzer/rhythm_analyzer.js'), context);
  const analyzer = Object.assign(new context.window.RhythmAnalyzerPlugin(), {
    canvas: { width: 100, height: 100 }, canvasCtx: { fillRect() {} }, audioNow: () => 7, drawGroove() {}
  });
  assert.equal(modulation(), 0.75 ** 2);
  analyzer.drawGraph();
  assert.equal(analyzer.midiSnapshot, presentation);
  assert.equal(analyzer.midiClockSource, presentation.clockSource);
  assert.equal(analyzer.midiClockAt(7).position, 20.125);
  assert.equal(analyzer.displayedTempo(0, 7), 120);

  presentation = { ...presentation, clockSource: {}, position: 10, playing: false };
  analyzer.drawGraph();
  assert.equal(analyzer.midiClockSource, presentation.clockSource);
  assert.equal(analyzer.midiClockAt(8).position, 10);

  presentation = null;
  assert.equal(modulation(), 0.375 ** 2);
  analyzer.drawGraph();
  assert.equal(analyzer.midiSnapshot, null);
});

test('the Visualizer Rhythm Analyzer keeps audio telemetry and honors its host beat preference', async () => {
  const { createAnalyzerDisplay, createAnalyzerState } = await assetModule('js/visualizer/visualizer-analyzer-display.js');
  const { createItem } = await assetModule('js/visualizer/visualizer-model.js');
  const item = createItem('rhythm-analyzer', 'rhythm');
  const renderContext = { save() {}, translate() {}, scale() {}, restore() {} };
  const canvas = { width: 100, height: 100, getContext: () => renderContext };
  let clock = { beat: { quarter: 8, bpm: 120 } };
  const snapshots = [];
  const audioFrames = [];
  let deliverFrame;
  const previous = globalThis.window;
  try {
    globalThis.window = { RhythmAnalyzerPlugin: class {
      initializeDisplayState() {}
      setParameters() {}
      handleMidiSnapshot(snapshot, lead) { snapshots.push([snapshot, lead]); }
      handleVisualizerTelemetry(frame) { audioFrames.push(frame); }
      drawVisualizerRhythm() {}
    } };
    const frame = { frameType: 28 };
    const sources = {
      audioManager: { getHostBeatPresentation: () => clock },
      getFrame: () => frame,
      getTelemetryLeadSeconds: () => 0.125,
      subscribeItem: (_, callback) => { deliverFrame = callback; }
    };
    const display = createAnalyzerDisplay(item, canvas, sources);
    deliverFrame(frame);
    display.draw(item, 0, canvas.width);
    assert.deepEqual(snapshots.pop(), [clock, 0.125]);
    assert.deepEqual(audioFrames, [frame]);

    const item3d = createItem('rhythm-analyzer-3d', 'rhythm3d');
    const analyzer3d = createAnalyzerState(item3d, sources);
    analyzer3d.sync(item3d);
    assert.deepEqual(snapshots.pop(), [clock, 0.125]);
    item3d.params.preferMidi = false;
    analyzer3d.sync(item3d);
    assert.deepEqual(snapshots.pop(), [null, 0]);

    item.params.preferMidi = false;
    display.draw(item, 0, canvas.width);
    assert.deepEqual(snapshots.pop(), [null, 0]);
    item.params.preferMidi = true;
    clock = null;
    display.draw(item, 0, canvas.width);
    assert.deepEqual(snapshots.pop(), [null, 0]);
  } finally {
    if (previous === undefined) delete globalThis.window; else globalThis.window = previous;
  }
});

test('bundled JSZip patch preserves cross-realm Uint8Array and ArrayBuffer bytes', async () => {
  const JSZip = await bundledZip();
  const input = vm.runInNewContext(`({
    view: new Uint8Array([99, 0, 127, 255, 77]).subarray(1, 4),
    buffer: new Uint8Array([0, 128, 255, 1]).buffer
  })`);
  const zip = new JSZip();
  zip.file('view.bin', input.view);
  zip.file('buffer.bin', input.buffer);
  const output = await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }));
  assert.deepEqual([...await output.file('view.bin').async('uint8array')], [0, 127, 255]);
  assert.deepEqual([...await output.file('buffer.bin').async('uint8array')], [0, 128, 255, 1]);
});

test('bundled backup dialog creates a real ZIP and restores saved presets through upstream service', async () => {
  const { UserDataBackupService } = await assetModule('js/user-data-backup/service.js');
  const { createUserDataBackupAdapter } = await assetModule('js/user-data-backup/adapters.js');
  const { createDefaultLayout } = await assetModule('js/visualizer/visualizer-model.js');
  const { openUserDataBackupDialog } = await assetModule('js/user-data-backup/dialog.js');
  const JSZip = await bundledZip();
  const loadZip = async () => JSZip;
  const store = (pipeline = {}, layouts = []) => {
    const adapter = createUserDataBackupAdapter({
      presetManager: { readBackupSnapshot: async () => structuredClone(pipeline),
        appendPreset: async (name, data) => { pipeline[name] = structuredClone(data); } },
      pluginPresetStore: { readBackupSnapshot: async () => ({}) },
      visualizerPresetStore: { readBackupSnapshot: async () => structuredClone(layouts),
        appendUserPreset: async (name, layout) => { layouts.push({ name, layout }); } },
      measurementStorage: { readBackupSnapshot: async () => [] },
      irLibrary: { readBackupSnapshot: async () => [] }
    });
    return { pipeline, layouts, service: new UserDataBackupService({ adapter, appVersion: '0.11.1', loadZip }) };
  };
  const context = await bootstrap(async () => ({ ok: true }));
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = context.document;
  globalThis.window = context.window;
  let output;
  context.window.__effetuneExportBackup = async (blob, fileName) => { output = { blob, fileName }; };
  try {
    const source = store({ Listening: { plugins: [{ nm: 'Volume', vl: -6 }] } },
      [{ name: 'Wide', layout: createDefaultLayout() }]);
    const modal = openUserDataBackupDialog({ service: source.service });
    const button = byClass(modal.element, 'backup-restore-primary');
    await until(() => button.disabled === false);
    await button.click();
    await until(() => !!output && button.disabled === false);
    const bytes = new Uint8Array(await output.blob.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 3, 4]);
    modal.close();
    const target = store();
    const restore = openUserDataBackupDialog({ service: target.service });
    await until(() => byClass(restore.element, 'backup-restore-dialog').attributes.get('aria-busy') === 'false');
    const tabs = byClass(restore.element, 'backup-restore-tabs');
    await tabs.children[1].click();
    const input = flatten(restore.element).find(node => node.tagName === 'INPUT' && node.type === 'file');
    input.files = [Object.assign(output.blob, { name: output.fileName })];
    await input.dispatch('change');
    const restoreButton = byClass(restore.element, 'backup-restore-primary');
    await until(() => restoreButton.disabled === false);
    await restoreButton.click();
    await until(() => target.layouts.length === 1 && restoreButton.disabled === false);
    assert.deepEqual(target.pipeline.Listening, source.pipeline.Listening);
    assert.deepEqual(target.layouts[0], source.layouts[0]);
    restore.close();
  } finally {
    if (previous.document === undefined) delete globalThis.document; else globalThis.document = previous.document;
    if (previous.window === undefined) delete globalThis.window; else globalThis.window = previous.window;
  }
});
