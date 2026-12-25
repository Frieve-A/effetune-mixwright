import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createOverlayHarness } from '../../external/effetune/tests/helpers/spectrum-overlay-harness.mjs';
import { installThemePaletteStub } from '../../external/effetune/tests/helpers/theme-palette-stub.mjs';
import { fileURLToPath } from 'node:url';

import * as irContract from '../../external/effetune/js/ir-library/ir-plugin-contract.js';
import { TelemetryHub } from '../../external/effetune/js/audio/telemetry-hub.js';
import {
  getPluginExecutionCapabilities
} from '../../external/effetune/js/audio/plugin-execution-capabilities.js';
import { applySerializedState } from '../../external/effetune/js/utils/serialization-utils.js';
import { SFZ_STORAGE_TABLE_VERSION, SFZ_STREAM_TABLE_VERSION, SF2_TABLE_VERSION } from '../../external/effetune/js/sfz/asset.js';
import { SFZ_SAMPLE_PAGE_FRAMES } from '../../external/effetune/js/sfz/sample-stream.js';
import { getSfzMaxBytes } from '../../external/effetune/js/sfz/limits.js';
import { MidiInputState } from '../../external/effetune/js/midi/smf-timeline.js';
import { getMidiEventList } from '../../external/effetune/js/midi/event-list.js';
import { boundLyrics, parseLrc } from '../../external/effetune/js/library/metadata/lyrics.js';
import { lyricsFrame, lyricsOpacity } from '../../external/effetune/js/visualizer/visualizer-lyrics.js';
import { normalizeLayout } from '../../external/effetune/js/visualizer/visualizer-model.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = await readFile(path.join(projectRoot, 'ui-shim', 'vst-audio-manager.js'), 'utf8');

test('native startup output readiness never requests a browser worklet gate', async () => {
  const method = source.match(/  fadeInOutputWhenReady\(\) \{[^\n]*\}/)?.[0];
  assert.ok(method);
  const context = {};
  vm.runInNewContext(`this.manager = { ${method} };`, context);
  context.manager._requestDspControl = () => assert.fail('native startup must not wait for browser outputReady');
  await context.manager.fadeInOutputWhenReady();
});
const generatedCatalogSource = await readFile(
  path.join(projectRoot, 'external', 'effetune', 'js', 'audio', 'dsp-params.generated.js'), 'utf8');
const pluginBaseSource = await readFile(
  path.join(projectRoot, 'external', 'effetune', 'plugins', 'plugin-base.js'), 'utf8');
const irReverbSource = await readFile(
  path.join(projectRoot, 'external', 'effetune', 'plugins', 'reverb', 'ir_reverb.js'), 'utf8');
const classStart = source.indexOf('const noop =');
const classEnd = source.indexOf('\nfunction fakeNode', classStart);
const rebuildStart = source.indexOf('  async rebuildPipeline()');
const rebuildEnd = source.indexOf('\n  serializePipeline(', rebuildStart);
const topologyCommitStart = source.indexOf('  commitPowerTopologyMutation(');
const topologyCommitEnd = source.indexOf('\n  registerPipelineProcessors()', topologyCommitStart);
const masterBypassStart = source.indexOf('  setMasterBypass(');
const masterBypassEnd = source.indexOf('\n  applyNativeBypass(', masterBypassStart);
const nowPlayingStart = source.indexOf('  getNowPlayingMetadata()');
const nowPlayingEnd = source.indexOf('\n  pollNativeTelemetry()', nowPlayingStart);
const nowPlayingMethods = source.slice(nowPlayingStart, nowPlayingEnd);
const readinessMethod = source.slice(source.indexOf('  applyNativeReadiness(info) {'),
  source.lastIndexOf('\n}'));

assert.notEqual(classStart, -1, 'NativePort class is missing');
assert.notEqual(classEnd, -1, 'NativePort class boundary is missing');
assert.notEqual(rebuildStart, -1, 'AudioManager.rebuildPipeline is missing');
assert.notEqual(rebuildEnd, -1, 'AudioManager.rebuildPipeline boundary is missing');
assert.notEqual(topologyCommitStart, -1, 'AudioManager.commitPowerTopologyMutation is missing');
assert.notEqual(topologyCommitEnd, -1,
  'AudioManager.commitPowerTopologyMutation boundary is missing');
assert.notEqual(masterBypassStart, -1, 'AudioManager.setMasterBypass is missing');
assert.notEqual(masterBypassEnd, -1, 'AudioManager.setMasterBypass boundary is missing');
assert.notEqual(nowPlayingStart, -1, 'AudioManager metadata getter is missing');
assert.notEqual(nowPlayingEnd, -1, 'AudioManager metadata methods boundary is missing');

function catalogExports() {
  const transformed = generatedCatalogSource
    .replaceAll('export const ', 'const ')
    .replaceAll('export function ', 'function ');
  const context = {};
  vm.runInNewContext(`${transformed}\nthis.catalog = { DSP_AUTOMATION_CATALOG, ` +
    'normalizeDSPAutomationValue, denormalizeDSPAutomationValue, ' +
    'packDSPAutomationValue, unpackDSPAutomationValue };', context);
  return context.catalog;
}

// The object the shim registers its listeners on. A Map keyed by event type can
// answer neither question the pointer-gesture contract turns on: whether a
// listener asked for the capture phase, and what an event whose target is a
// descendant does to a listener on the window. Both are modelled here, and
// nothing else is. An event reaches a window listener when it is targeted at the
// window itself, when the listener is capturing -- every event traverses the
// capture phase on its way down to a descendant -- or when it bubbles back up.
function createEventTarget() {
  return {
    registrations: [],
    addEventListener(type, listener, options) {
      this.registrations.push({
        type,
        listener,
        capture: options === true || options?.capture === true
      });
    },
    removeEventListener(type, listener, options) {
      const capture = options === true || options?.capture === true;
      const index = this.registrations.findIndex(entry => entry.type === type &&
        entry.listener === listener && entry.capture === capture);
      if (index >= 0) this.registrations.splice(index, 1);
    },
    listenersFor(type) {
      return this.registrations.filter(entry => entry.type === type);
    },
    hasListener(type) { return this.listenersFor(type).length > 0; },
    dispatch(type, options = {}) {
      const { target = this, bubbles = false, ...rest } = options;
      const event = { type, target, currentTarget: this, bubbles, ...rest };
      for (const entry of [...this.registrations]) {
        if (entry.type !== type) continue;
        if (target !== this && !entry.capture && !bubbles) continue;
        entry.listener(event);
      }
      return event;
    }
  };
}

function createNativePort() {
  const hostCalls = [];
  const context = {
    ArrayBuffer,
    atob,
    btoa,
    clearTimeout,
    console,
    DataView,
    document: createEventTarget(),
    Float32Array,
    SFZ_STORAGE_TABLE_VERSION,
    SFZ_STREAM_TABLE_VERSION,
    SF2_TABLE_VERSION,
    SFZ_SAMPLE_PAGE_FRAMES,
    getSfzMaxBytes,
    getPluginExecutionCapabilities,
    boundLyrics,
    parseLrc,
    performance,
    queueMicrotask,
    setTimeout,
    Uint32Array,
    Uint8Array,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    window: Object.assign(createEventTarget(), {
      app: { initialized: false },
      __effetuneHostCall: async (type, payload) => {
        hostCalls.push({ type, payload });
        return type === 'pipeline/assetCommit' ? { ok: true, state: 3 } : { ok: true };
      }
    })
  };
  const catalog = catalogExports();
  Object.assign(context, catalog);
  vm.runInNewContext(`${source.slice(classStart, classEnd)}\n` +
    `this.NowPlayingManager = class { ${nowPlayingMethods} };\n` +
    'this.NativePort = NativePort; this.normalizePlugin = normalizePlugin;', context);
  const owner = {
    preserveReadyNativePipelineDuringStartup: true,
    currentPipeline: 'A',
    pipelineA: [],
    pipelineB: [],
    getCurrentPipeline() {
      return this.currentPipeline === 'B' ? this.pipelineB : this.pipelineA;
    },
    applyHostAutomationDeltas() {},
    applyNativeExecutionStates() {},
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {},
    nowPlayingRevision: 0,
    nowPlayingMetadata: null,
    lyricsRevision: 0,
    lyricsSnapshot: null,
    getNowPlayingMetadata: context.NowPlayingManager.prototype.getNowPlayingMetadata,
    applyNativeNowPlaying: context.NowPlayingManager.prototype.applyNativeNowPlaying,
    applyNativeLyrics: context.NowPlayingManager.prototype.applyNativeLyrics,
    getVisualizerLyrics: context.NowPlayingManager.prototype.getVisualizerLyrics,
    getHostDisplaySeconds: context.NowPlayingManager.prototype.getHostDisplaySeconds,
    getHostTransport: context.NowPlayingManager.prototype.getHostTransport,
    applyNativeHostTransport: context.NowPlayingManager.prototype.applyNativeHostTransport
  };
  const port = new context.NativePort(owner);
  const node = { port };
  context.window.workletNode = node;
  return { context, hostCalls, node, port };
}

function spectrumFrame(mode = 'after', id = 7, amplitude = .5) {
  const encode = level => Buffer.from(new Float32Array(4096).fill(level).buffer).toString('base64');
  return { type: 'spectrumOverlay', spectrumPluginId: id, mode, quality: 'normal',
    outputBuffer: encode(amplitude), ...(mode === 'compare' ? { inputBuffer: encode(amplitude * 2) } : {}),
    bufferPosition: 0, sampleRate: 48000 };
}

function createMidiTelemetryManager() {
  const start = source.indexOf('  applyNativeMidiInput(');
  const end = source.indexOf('  hasSfzSampleStreaming()', start);
  const context = { MidiInputState, getMidiEventList, performance };
  vm.runInNewContext(`this.Manager = class { ${nowPlayingMethods} ${source.slice(start, end)} };`, context);
  const manager = new context.Manager();
  manager.getCurrentPipeline = () => [];
  return manager;
}

test('the host MIDI presentation exposes held notes, event rows and the DAW beat across loss', () => {
  const manager = createMidiTelemetryManager();
  manager.applyNativeHostTransport({ hostTransport: { available: true, projectTimeSamples: 191520,
    sampleRate: 48000, discontinuityRevision: 1, midiTimeSeconds: 4, tempoBpm: 120, ppqPosition: 8, playing: true } });
  manager.applyNativeMidiInput({ midiGeneration: 1, midiPosition: 4, midiEvents: [[3.9, 0x643c90]] });
  const playing = manager.getLiveMidiPresentation();
  assert.equal(playing.live.channels[0].notes[0].pitch, 60);
  assert.equal(playing.eventRows[0].type, 'Note On');
  assert.equal(playing.eventRows[0].position, '3.900');
  assert.equal(playing.beatAt(3.9).quarter, 7.8);
  manager.applyNativeHostTransport({ hostTransport: { available: true, projectTimeSamples: 192000,
    sampleRate: 48000, discontinuityRevision: 2, midiTimeSeconds: 4.1, tempoBpm: 120, ppqPosition: 8, playing: false } });
  manager.applyNativeMidiInput({ midiGeneration: 2, midiPosition: 4.1, midiEvents: [], midiDroppedEvents: 1 });
  const stopped = manager.getLiveMidiPresentation();
  assert.equal(stopped.live.channels[0].notes.length, 0);
  assert.equal(stopped.eventRows.length, 0);
  assert.equal(stopped.paused, true);
  assert.equal(stopped.beatAt(4.2).quarter, 8);
});

test('audio-only telemetry exposes the DAW beat without switching to MIDI displays', () => {
  const manager = createMidiTelemetryManager();
  const poll = (midiPosition, hostTransport) => {
    manager.applyNativeHostTransport({ hostTransport: { available: true, projectTimeSamples: 192000,
      sampleRate: 48000, ...hostTransport } });
    manager.applyNativeMidiInput({ midiGeneration: 1, midiPosition, midiEvents: [] });
  };

  poll(4, { midiTimeSeconds: 4, tempoBpm: 120, ppqPosition: 8.25, playing: true });
  const playing = manager.getHostBeatPresentation();
  assert.equal(playing.beat.quarter, 8.25);
  assert.equal(playing.beatAt(3.875).quarter, 8);
  assert.equal(manager.getLiveMidiPresentation(), null);

  poll(4.5, { midiTimeSeconds: 4.5, tempoBpm: 90, ppqPosition: 9.25, playing: false });
  const paused = manager.getHostBeatPresentation();
  assert.equal(paused.clockSource, playing.clockSource);
  assert.equal(paused.playing, false);
  assert.equal(paused.beat.bpm, 90);
  assert.equal(paused.beatAt(5).quarter, 9.25);
  assert.equal(paused.beatAt(4.25).quarter, 8.75);

  poll(5, { tempoBpm: 90, ppqPosition: 9.25, playing: true });
  assert.equal(manager.getHostBeatPresentation(), null);
  assert.equal(paused.beatAt(5).quarter, 9.25);
  poll(5.5, { midiTimeSeconds: 5.5, tempoBpm: 90, ppqPosition: 10, playing: true });
  assert.notEqual(manager.getHostBeatPresentation().clockSource, paused.clockSource);
});

test('the DAW beat keeps its paired transport time when the MIDI packet is ahead', () => {
  const manager = createMidiTelemetryManager();
  const transport = { available: true, projectTimeSamples: 191520, sampleRate: 48000,
    discontinuityRevision: 1, midiTimeSeconds: 4, tempoBpm: 120, ppqPosition: 8, playing: true };
  const poll = ({ midiPosition, ...snapshot }, midiEvents = []) => {
    manager.applyNativeHostTransport(snapshot);
    manager.applyNativeMidiInput({ midiGeneration: 1, midiPosition, midiEvents });
    return manager.getLiveMidiPresentation();
  };

  const first = poll({ hostTransport: transport, midiPosition: 4.125 }, [[4.0625, 0x643c90]]);
  assert.equal(first.position, 4.125);
  assert.equal(first.eventRows[0].position, '4.063');
  assert.equal(first.beatAt(4).quarter, 8);
  assert.equal(first.beat.quarter, 8.25);

  const raced = poll({ midiPosition: 4.25 });
  assert.equal(raced.beat.quarter, 8.5);

  const changed = poll({ hostTransport: { ...transport, projectTimeSamples: 197520,
    midiTimeSeconds: 4.125, tempoBpm: 60, ppqPosition: 8.25 }, midiPosition: 4.375 });
  assert.equal(changed.beatAt(4.0625).quarter, 8.125);
  assert.equal(changed.beatAt(4.25).quarter, 8.375);
  assert.equal(changed.beat.quarter, 8.5);
});

test('streamed instruments pin every sample page before commit and cancel rejected transfers', async () => {
  const { context, hostCalls, node, port } = createNativePort();
  const { owner } = port;
  owner.nativeNode = node;
  let closed = 0;
  const descriptor = {
    footprintBytes: 100000,
    async sampleProviderFactory({ generation, publish }) {
      return {
        samples: [{ sample: 0, frames: SFZ_SAMPLE_PAGE_FRAMES + 1, channels: 1 }],
        async requestPages(requests) {
          for (const { sample, pageIndex, resident } of requests) {
            assert.equal(resident, true);
            const frames = pageIndex ? 1 : SFZ_SAMPLE_PAGE_FRAMES;
            await publish({ generation, sample, pageIndex, frames, channels: 1, pcm: new Float32Array(frames) });
          }
        },
        close() { ++closed; }
      };
    }
  };
  const plugin = { id: 7, getWasmAssetOperationRevision: () => 5, getWasmAssetRevisionDescriptor: () => descriptor };
  owner.pipelineA = [plugin];
  const payload = new ArrayBuffer(104);
  const header = new DataView(payload);
  header.setUint32(0, 0x31415445, true);
  header.setUint32(32, 0x53465a, true);
  header.setUint32(36, SF2_TABLE_VERSION, true);
  header.setUint32(88, 2, true);
  const message = { pluginId: plugin.id, slot: 0, operationRevision: 5, payload };
  await port.setPluginAsset(message, plugin);
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/assetBegin', 'pipeline/assetChunk',
    'pipeline/assetPage', 'pipeline/assetPage', 'pipeline/assetCommit']);
  assert.deepEqual(hostCalls.filter(call => call.type === 'pipeline/assetPage').map(({ payload }) =>
    [payload.generation, payload.page, payload.flags, Buffer.from(payload.bytes, 'base64').length]),
  [[1, 0, 1, SFZ_SAMPLE_PAGE_FRAMES * 4], [1, 1, 1, 4]]);
  assert.equal(closed, 1);
  hostCalls.length = 0;
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    if (type === 'pipeline/assetPage') throw new Error('Native staging rejected the sample');
    return { ok: true };
  };
  await assert.rejects(port.setPluginAsset(message, plugin), /staging rejected/);
  assert.equal(hostCalls.at(-1).type, 'pipeline/assetCancel');
  assert.equal(closed, 2);
});

test('native SF2 loads the pinned source in one commit and closes the session on failure', async () => {
  const { context, hostCalls, node, port } = createNativePort();
  const payload = new ArrayBuffer(104);
  const header = new DataView(payload);
  header.setUint32(0, 0x31415445, true);
  header.setUint32(32, 0x53465a, true);
  header.setUint32(36, SF2_TABLE_VERSION, true);
  const source = { id: 'a'.repeat(24), relativePath: 'Bank.sf2', revision: 'pinned',
    samples: [[256, 100000, null], [200256, 200, 300000]] };
  const sampleProviderFactory = Object.assign(() => assert.fail('PCM must stay native'), { nativeSf2: source });
  vm.runInNewContext(`${pluginBaseSource}
    this.plugin = new (class extends PluginBase {}); this.plugin.id = 17;`, context);
  const { plugin } = context;
  port.owner.pipelineA = [plugin];
  port.owner.nativeNode = node;
  plugin.setWasmAssetTargetResolver(() => [node]);
  let fail = false;
  const readId = 'b'.repeat(24);
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    if (type === 'sfz/openRead') return { ok: true, data: { readId } };
    if (type === 'pipeline/assetCommit') {
      if (fail) throw new Error('The source changed');
      return { ok: true, state: 3 };
    }
    return { ok: true };
  };
  const send = async () => {
    plugin.setWasmAsset(0, { payload, footprintBytes: 4096, sampleProviderFactory });
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(port.assetOperations.values());
  };
  await send();
  assert.deepEqual(hostCalls.map(({ type }) => type),
    ['pipeline/assetBegin', 'pipeline/assetChunk', 'sfz/openRead', 'pipeline/assetCommit', 'sfz/closeRead']);
  const { samples, ...grant } = source;
  assert.deepEqual(JSON.parse(JSON.stringify(hostCalls[2].payload)), { ...grant, maxBytes: 1024 ** 3 });
  assert.deepEqual(JSON.parse(JSON.stringify(hostCalls[3].payload.nativeSf2)), { readId, samples });
  assert.equal(plugin._wasmAssetStates.get(0) & 255, 3);
  fail = true;
  await send();
  assert.deepEqual(hostCalls.map(({ type }) => type).filter(type => type !== 'pipeline/assetState').slice(-2),
    ['sfz/closeRead', 'pipeline/assetCancel']);
  port.close();
  plugin.cleanup();
});

function installSpectrumPolling({ context, port }) {
  const start = source.indexOf('  async pollNativeTelemetryOnce()');
  const end = source.indexOf('\n  async initAudio()', start);
  vm.runInNewContext(`this.poll = (class { ${source.slice(start, end)} }).prototype.pollNativeTelemetryOnce;`, context);
  Object.assign(port.owner, { nativePort: port, applyNativePerformanceStatus() {},
    applyNativeRuntimeEvents() {},
    applyHostDiagnostics() {}, applyNativeBypass() {}, telemetryWasHidden: false,
    telemetryHub: { handleMessage() { assert.fail('empty DSP packets must not enter TelemetryHub'); } } });
  return () => context.poll.call(port.owner);
}

test('SoundFont drag waits for its native application receipt and receives mixer frame timing', async () => {
  const fixture = createNativePort();
  const { context, hostCalls, port } = fixture;
  const poll = installSpectrumPolling(fixture);
  const start = source.indexOf('  async sendSoundFontMixerAction(');
  const end = source.indexOf('\n  updateExposedProperties()', start);
  vm.runInNewContext(`this.MixerManager = class { ${source.slice(start, end)} };`, context);
  const plugin = { id: 7, sf: 'bank' };
  const packets = [];
  Object.assign(port.owner, {
    pipelineA: [plugin], nextSoundFontControlRequestId: 0, pendingSoundFontControls: new Map(),
    telemetryHub: { handleMessage: message => packets.push(message) }
  });
  for (const [channel, bank, xg, messages] of [
    [9, 4, false, [0x0400b9, 0x0020b9, 0x0005c9]],
    [0, 4, true, [0x0000b0, 0x0420b0, 0x0005c0]],
    [2, 128, true, [0x0005c2]]
  ]) {
    await context.MixerManager.prototype.sendSoundFontMixerAction.call(port.owner, plugin,
      { type: 'program', channel, bank, xg, program: 5 });
    assert.deepEqual(Array.from(hostCalls.at(-1).payload.messages), messages);
  }
  const send = () => context.MixerManager.prototype.sendSoundFontMixerAction.call(port.owner, plugin,
    { type: 'control', channel: 0, controller: 10, value: 51 }, true);
  const setTimeout = context.setTimeout;
  const callbacks = [];
  context.setTimeout = callback => callbacks.push(callback);
  let appliedFrame;
  const pending = send().then(frame => { appliedFrame = frame; });
  context.setTimeout = setTimeout;
  assert.deepEqual(callbacks, [], 'an accepted edit waits indefinitely while the DAW is idle');
  const { type, payload } = hostCalls.at(-1);
  assert.equal(type, 'soundFont/control');
  let reply = { soundFontControlResults: [{ requestId: payload.requestId + 1, appliedFrame: 64 }],
    packet: 'AA==', bytes: 1, mixerEndFrame: 64 };
  context.window.__effetuneHostCall = async () => reply;
  await poll();
  assert.equal(appliedFrame, undefined, 'enqueue and unrelated receipts must not settle the drag');
  assert.equal(port.owner.pendingSoundFontControls.size, 1);
  reply = { soundFontControlResults: [{ requestId: payload.requestId, appliedFrame: 64 }],
    packet: 'AA==', bytes: 1, mixerEndFrame: 128 };
  await poll();
  await pending;
  assert.equal(appliedFrame, 64);
  assert.deepEqual(packets.map(packet => packet.mixerEndFrame), [64, 128]);
  assert.equal(port.owner.pendingSoundFontControls.size, 0);
  const closing = assert.rejects(send(), /SoundFont editor closed/);
  port.close();
  await closing;
  assert.equal(port.owner.pendingSoundFontControls.size, 0);
});

test('native telemetry preserves Note history within a source and accepts restarted instances', async () => {
  const fixture = createNativePort();
  const { context, port } = fixture;
  installSpectrumPolling(fixture);
  const start = source.indexOf('  pollNativeTelemetry()');
  const end = source.indexOf('\n  async initAudio()', start);
  vm.runInNewContext(`this.PollManager = class { ${source.slice(start, end)} };`, context);
  Object.assign(port.owner, {
    pollNativeTelemetry: context.PollManager.prototype.pollNativeTelemetry,
    pollNativeTelemetryOnce: context.PollManager.prototype.pollNativeTelemetryOnce
  });
  const hub = new TelemetryHub({ now: () => 0, schedule: () => 1, cancel() {} });
  port.owner.telemetryHub = hub;
  context.window.dspTelemetryHub = hub;
  context.PluginBase = class {
    constructor() { this.enabled = true; this._sectionEnabled = true; }
    registerProcessor() {}
  };
  const noteSource = await readFile(path.join(projectRoot,
    'external/effetune/plugins/analyzer/note_spectrogram.js'), 'utf8');
  vm.runInNewContext(noteSource, context);
  const note = new context.window.NoteSpectrogramPlugin();
  note.id = 7;
  assert.equal(note.ensureDspTelemetrySubscription(), true);
  const outputTap = 0xf0000000;
  const sources = instanceId => ({ 7: { instanceId }, [outputTap]: { instanceId: 'output:1' } });
  const packet = (frameIndex, generation, tap = 7) => {
    // Current native Note v6 payload, including its empty revision planes.
    const bytes = new ArrayBuffer(16 + 9192);
    const view = new DataView(bytes);
    view.setUint16(0, 24, true);
    view.setUint16(2, 6, true);
    view.setUint32(4, tap, true);
    view.setUint16(12, 9192, true);
    view.setFloat32(16, 48000, true);
    view.setFloat32(20, 10 + frameIndex * .02, true);
    view.setUint16(24, 440, true);
    view.setUint16(26, 21, true);
    view.setFloat32(28, .02, true);
    view.setUint32(32, frameIndex, true);
    view.setUint32(36, 5, true);
    view.setUint32(40, generation, true);
    view.setFloat32(48, 1, true);
    return { bytes: bytes.byteLength, packet: Buffer.from(bytes).toString('base64') };
  };
  let reply;
  context.window.__effetuneHostCall = async () => reply;
  const poll = async (instance, frame, generation) => {
    reply = { telemetrySources: sources(instance), ...packet(frame, generation) };
    await port.owner.pollNativeTelemetry();
    assert.equal(hub.stats.subscriberErrors, 0);
  };
  await poll('pipeline:1', 100, 2);
  assert.equal(note.lastFrameIndex, 100);
  assert.equal(note.history[0], 1, 'the actual Note UI writes the received column');
  const originalSource = note.telemetrySource;
  const outputSource = hub.sources.get(outputTap);
  await poll('pipeline:1', 0, 2);
  assert.equal(note.lastFrameIndex, 100, 'same-source backwards frame guards remain intact');
  await poll('pipeline:2', 0, 2);
  assert.equal(note.lastFrameIndex, 0, 'recreated instance accepts its initial frame without an OFF/ON gesture');
  assert.notEqual(note.telemetrySource, originalSource);
  assert.equal(hub.sources.get(outputTap), outputSource, 'pipeline replacement retains output history identity');
  await poll('pipeline:2', 100, 4);
  hub.setVisualSyncResolver(() => 1000);
  await poll('pipeline:2', 101, 4);
  reply = { telemetrySources: sources('pipeline:2'), ...packet(1, 2, outputTap) };
  await port.owner.pollNativeTelemetry();
  assert.equal(hub.visualSyncQueue.length, 2);
  let resolvePoll;
  context.window.__effetuneHostCall = () => new Promise(resolve => { resolvePoll = resolve; });
  const pending = port.owner.pollNativeTelemetry();
  assert.equal(port.owner.pollNativeTelemetry(), pending, 'source snapshots cannot overtake one another');
  resolvePoll({ telemetrySources: sources('pipeline:3'), bytes: 0, packet: '' });
  await pending;
  assert.equal(hub.visualSyncQueue.length, 1, 'empty replacement poll discards only obsolete pipeline frames');
  assert.equal(hub.visualSyncQueue[0].frame.tapId, outputTap);
  hub.setVisualSyncResolver(null);
  context.window.__effetuneHostCall = async () => reply;
  await poll('pipeline:3', 0, 2);
  assert.equal(note.activeGeneration, 2, 'a new instance may also restart at an older generation');
  assert.equal(note.lastFrameIndex, 0);
  await poll('pipeline:3', 1, 2);
  assert.equal(note.lastFrameIndex, 1, 'replacement continues advancing');
  note.disposeDspTelemetrySubscription();
});

test('host track metadata replaces and clears without DSP packets and reuses unchanged artwork', async () => {
  const fixture = createNativePort();
  const { context, port } = fixture;
  vm.runInNewContext('Object.hasOwn = undefined;', context);
  assert.equal(vm.runInNewContext('Object.hasOwn', context), undefined);
  const poll = installSpectrumPolling(fixture);
  const calls = [];
  let revision = 1;
  let metadata = null;
  context.window.__effetuneHostCall = async (type, payload) => {
    calls.push({ type, payload });
    return { bytes: 0, nowPlayingRevision: revision,
      ...(payload.nowPlayingRevision !== revision && { nowPlaying: metadata }) };
  };
  try {
    await poll();
    assert.equal(port.owner.getNowPlayingMetadata(), null, 'ordinary hosts have no track metadata');
    assert.equal(calls[0].payload.nowPlayingRevision, 0);
    metadata = { title: '曲名 🎵', album: 'アルバム', artist: '演奏者',
      artwork: [{ src: 'data:image/png;base64,iVBORw0KGgo=' }] };
    revision++;
    await poll();
    assert.equal(port.owner.getNowPlayingMetadata(), metadata);
    assert.equal(calls.at(-1).payload.nowPlayingRevision, 1);
    await poll();
    assert.equal(calls.at(-1).payload.nowPlayingRevision, 2);
    assert.equal(port.owner.getNowPlayingMetadata(), metadata, 'unchanged replies retain the cached image');
    metadata = { title: 'Next track', album: '', artist: '', artwork: [] };
    revision++;
    await poll();
    assert.equal(port.owner.getNowPlayingMetadata(), metadata, 'a new track cannot retain old artwork or tags');
    metadata = null;
    revision++;
    context.document.hidden = true;
    await poll();
    assert.equal(calls.at(-1).type, 'host/getInfo');
    assert.equal(calls.at(-1).payload.nowPlayingRevision, 3);
    assert.equal(port.owner.getNowPlayingMetadata(), null, 'an empty snapshot clears while the editor is hidden');
    port.owner.applyNativeNowPlaying({ nowPlayingRevision: 2, nowPlaying: { title: 'Stale startup reply' } });
    assert.equal(port.owner.getNowPlayingMetadata(), null, 'an overlapping old reply cannot restore a cleared track');
  } finally { port.close(); }
});

test('native project transport is cached from visible and hidden polls without DSP packets', async () => {
  const fixture = createNativePort();
  const { context, port } = fixture;
  const poll = installSpectrumPolling(fixture);
  const calls = [];
  let transport = { available: true, projectTimeSamples: 96000, sampleRate: 48000, playing: true };
  context.window.__effetuneHostCall = async type => {
    calls.push(type);
    return { bytes: 0, hostTransport: transport };
  };
  try {
    assert.equal(port.owner.getHostTransport(), null);
    await poll();
    assert.deepEqual({ ...port.owner.getHostTransport() }, transport);
    transport = { ...transport, projectTimeSamples: -24000, playing: false };
    context.document.hidden = true;
    await poll();
    assert.equal(calls.at(-1), 'host/getInfo');
    assert.equal(port.owner.getHostTransport().projectTimeSamples, -24000);
    assert.equal(port.owner.getHostTransport().playing, false);
    context.document.hidden = false;
    await poll();
    assert.equal(calls.at(-1), 'telemetry/discard');
    transport = { available: false, projectTimeSamples: 0, sampleRate: 0, playing: false };
    await poll();
    assert.equal(calls.at(-1), 'telemetry/read');
    assert.equal(port.owner.getHostTransport(), null);
  } finally { port.close(); }
});

const lyricStageItem = normalizeLayout(JSON.parse(await readFile(path.join(projectRoot,
  'external', 'effetune', 'presets', 'visualizer', '16x9.json'), 'utf8'))['Lyric Stage'])
  .items.find(item => item.type === 'lyrics');
assert.ok(lyricStageItem, 'the Lyric Stage preset has a lyrics item');

// The shared display clock and lyrics accessor over a stubbed performance clock.
function createLyricsManager({ latency = 0, parse = parseLrc } = {}) {
  const clock = { now: 0 };
  const context = { boundLyrics, parseLrc: parse, performance: { now: () => clock.now } };
  vm.runInNewContext(`${source.slice(classStart, classEnd)}\n` +
    `this.Manager = class { ${nowPlayingMethods} };\n` +
    'this.cap = HOST_CLOCK_EXTRAPOLATION_SECONDS; this.unclocked = UNCLOCKED_TIME;', context);
  const manager = new context.Manager();
  manager.dspPipelineLatencySamples = latency;
  const transport = (projectTimeSamples, playing, sampleRate = 48000, discontinuityRevision = 1) =>
    manager.applyNativeHostTransport({
      hostTransport: { available: true, projectTimeSamples, sampleRate, playing, discontinuityRevision }
    });
  let revision = 0;
  const load = lyrics => manager.applyNativeLyrics({ lyricsRevision: ++revision, lyrics });
  return { manager, clock, transport, load, cap: context.cap, unclocked: context.unclocked };
}

const near = (actual, expected, message) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? 'value'}: ${actual} !== ${expected}`);
const plain = value => JSON.parse(JSON.stringify(value));

test('host lyrics replace and clear by revision and ignore stale or incomplete replies', async () => {
  const fixture = createNativePort();
  const { context, port } = fixture;
  vm.runInNewContext('Object.hasOwn = undefined;', context);
  const poll = installSpectrumPolling(fixture);
  const calls = [];
  let revision = 0;
  let lyrics = null;
  context.window.__effetuneHostCall = async (type, payload) => {
    calls.push({ type, payload });
    return { bytes: 0, lyricsRevision: revision,
      ...(payload.lyricsRevision !== revision && { lyrics }) };
  };
  const lines = () => port.owner.getVisualizerLyrics()?.data.lines.map(line => line.text) ?? null;
  try {
    await poll();
    assert.equal(calls[0].payload.lyricsRevision, 0, 'the poll sends the cached revision explicitly');
    assert.equal(lines(), null, 'ordinary hosts have no lyrics');
    lyrics = { text: 'First\nSecond', format: 'text', timeOffset: 0, duration: 0 };
    revision = 1;
    await poll();
    assert.deepEqual(lines(), ['First', 'Second']);
    await poll();
    assert.equal(calls.at(-1).payload.lyricsRevision, 1);
    assert.deepEqual(lines(), ['First', 'Second'], 'unchanged replies retain the cached lyrics');
    port.owner.applyNativeLyrics({ lyricsRevision: 5 });
    port.owner.applyNativeLyrics({ lyricsRevision: 2.5, lyrics: { text: 'Bad', format: 'text' } });
    assert.equal(port.owner.lyricsRevision, 1, 'a reply without a snapshot or an integer revision is ignored');
    assert.deepEqual(lines(), ['First', 'Second']);
    lyrics = null;
    revision = 2;
    context.document.hidden = true;
    await poll();
    assert.equal(calls.at(-1).type, 'host/getInfo');
    assert.equal(calls.at(-1).payload.lyricsRevision, 1);
    assert.equal(lines(), null, 'an empty snapshot clears while the editor is hidden');
    port.owner.applyNativeLyrics({ lyricsRevision: 1,
      lyrics: { text: 'Stale startup reply', format: 'text', timeOffset: 0, duration: 0 } });
    assert.equal(lines(), null, 'an overlapping old reply cannot restore cleared lyrics');
  } finally { port.close(); }
});

test('host lyrics are parsed once per revision', () => {
  let parses = 0;
  const { manager, load } = createLyricsManager({ parse: text => { parses++; return parseLrc(text); } });
  assert.equal(manager.getVisualizerLyrics(), null);
  load({ text: '[00:01.00]One', format: 'lrc', timeOffset: 0, duration: 0 });
  const first = manager.getVisualizerLyrics().data;
  assert.equal(manager.getVisualizerLyrics().data, first, 'every frame reuses the cached model');
  assert.equal(parses, 1);
  load({ text: '[00:02.00]Two', format: 'lrc', timeOffset: 0, duration: 0 });
  assert.equal(manager.getVisualizerLyrics().data.lines[0].text, 'Two');
  manager.getVisualizerLyrics();
  assert.equal(parses, 2);
});

test('host lyrics formats map to the upstream model with the transport clock', () => {
  const { manager, clock, transport, load } = createLyricsManager();
  load({ text: '[offset:+500]\n[00:02.00]Two\n[00:01.00]One', format: 'lrc', timeOffset: 0, duration: 0 });
  assert.deepEqual(plain(manager.getVisualizerLyrics().data),
    { synced: true, lines: [{ time: 0.5, text: 'One' }, { time: 1.5, text: 'Two' }] });
  load({ text: '[00:01.00]<00:01.00>Hel<00:01.50>lo', format: 'lrc', timeOffset: 0, duration: 0 });
  assert.deepEqual(plain(manager.getVisualizerLyrics().data), { synced: true, lines: [{ time: 1, text: 'Hello',
    words: [{ time: 1, text: 'Hel' }, { time: 1.5, text: 'lo' }] }] });
  load({ text: 'Just words\nwithout tags', format: 'lrc', timeOffset: 0, duration: 0 });
  assert.deepEqual(plain(manager.getVisualizerLyrics().data),
    { synced: false, lines: [{ text: 'Just words' }, { text: 'without tags' }] });
  load({ text: 'Plain', format: 'text', timeOffset: 0, duration: 0 });
  assert.deepEqual(plain(manager.getVisualizerLyrics().data), { synced: false, lines: [{ text: 'Plain' }] });
  load({ text: '{"synced":false,"lines":[{"text":"B"},{"text":"A"}],"extra":1}', format: 'json',
    timeOffset: 0, duration: 0 });
  assert.deepEqual(plain(manager.getVisualizerLyrics().data),
    { synced: false, lines: [{ text: 'B' }, { text: 'A' }] }, 'unsynced JSON keeps source order');
  load({ text: '{"synced":true,', format: 'json', timeOffset: 0, duration: 0 });
  assert.equal(manager.getVisualizerLyrics(), null, 'malformed JSON renders no lyrics');

  load({ text: '{"synced":true,"lines":[{"time":1,"text":"A"}]}', format: 'json', timeOffset: 0.5, duration: 180 });
  assert.deepEqual(plain(manager.getVisualizerLyrics()),
    { data: { synced: true, lines: [{ time: 1, text: 'A' }] }, time: 0, duration: 0, isStopped: true },
    'synced lyrics without a transport stop at time zero');
  transport(96000, false);
  clock.now = 5000;
  assert.deepEqual(plain(manager.getVisualizerLyrics()),
    { data: { synced: true, lines: [{ time: 1, text: 'A' }] }, time: 1.5, duration: 180, isStopped: false },
    'a paused transport keeps the frozen position, shifted by timeOffset');
  transport(96000, true);
  clock.now = 5100;
  const playing = manager.getVisualizerLyrics();
  near(playing.time, 1.6, 'playing time');
  assert.equal(playing.isStopped, false);
  assert.equal(playing.duration, 180);
});

test('host lyrics carry ruby through enhanced LRC and normalized JSON', () => {
  const { manager, load } = createLyricsManager();
  load({ format: 'lrc', timeOffset: 0, duration: 0,
    text: '[00:01]<00:01>漢字(かんじ)と<00:02>熟語[じゅくご]<00:03>歌《uta》' });
  assert.deepEqual(plain(manager.getVisualizerLyrics().data), { synced: true, lines: [{
    time: 1,
    text: '漢字と熟語歌',
    words: [{ time: 1, text: '漢字と' }, { time: 2, text: '熟語' }, { time: 3, text: '歌' }],
    ruby: [{ start: 0, end: 2, text: 'かんじ' }, { start: 3, end: 5, text: 'じゅくご' },
      { start: 5, end: 6, text: 'uta' }]
  }] });

  const line = { text: '🎵漢字', ruby: [{ start: 2, end: 4, text: 'かんじ' }] };
  for (const synced of [true, false]) {
    const model = { synced, lines: [synced ? { ...line, time: 1 } : line] };
    load({ format: 'json', timeOffset: 0, duration: 0, text: JSON.stringify(model) });
    assert.deepEqual(plain(manager.getVisualizerLyrics().data), model);
  }
});

test('host lyrics without a transport clock stay visible when unsynced and stop when synced', () => {
  const { manager, load, unclocked } = createLyricsManager();
  assert.equal(unclocked, 1e9);
  manager.getHostTransport = () => null;
  load({ text: 'First\nSecond', format: 'text', timeOffset: 2, duration: 120 });
  const unsynced = manager.getVisualizerLyrics();
  assert.deepEqual({ ...unsynced, data: undefined },
    { data: undefined, time: 1e9, duration: 0, isStopped: false });
  assert.ok(lyricsOpacity(lyricStageItem, unsynced, false) > 0, 'the fade-in head is complete');
  const unsyncedFrame = lyricsFrame(lyricStageItem, unsynced, false);
  assert.equal(unsyncedFrame.rows[0].text, 'First');
  assert.equal(unsyncedFrame.p, 0, 'the static list starts at the first line');

  load({ text: '[00:01.00]One\n[00:02.00]Two', format: 'lrc', timeOffset: 2, duration: 120 });
  const synced = manager.getVisualizerLyrics();
  assert.deepEqual({ ...synced, data: undefined }, { data: undefined, time: 0, duration: 0, isStopped: true });
  const editFrame = lyricsFrame(lyricStageItem, synced, true);
  assert.equal(editFrame.placeholder, undefined);
  assert.deepEqual(editFrame.rows.map(row => row.text), ['One', 'Two'], 'edit mode renders the lines statically');
  assert.equal(lyricsOpacity(lyricStageItem, synced, false), 0, 'the playback view hides stopped lyrics');
});

test('host lyrics time is shifted back by the pipeline latency at the host rate', () => {
  const { manager, transport, load } = createLyricsManager({ latency: 4800 });
  load({ text: 'Line', format: 'text', timeOffset: 0, duration: 0 });
  // An oversampled engine reports a higher context rate; latency stays in host-rate samples.
  manager.audioContext = { sampleRate: 192000 };
  manager.contextManager = { audioContext: { sampleRate: 192000 } };
  transport(96000, false);
  near(manager.getVisualizerLyrics().time, 1.9);
  near(manager.getHostDisplaySeconds(), 1.9);
  manager.dspPipelineLatencySamples = 200000;
  assert.equal(manager.getVisualizerLyrics().time, 0, 'positions inside the latency clamp to zero');
});

test('text host lyrics stay literal and one leading BOM is ignored for every format', () => {
  const { manager, load } = createLyricsManager();
  const model = lyrics => {
    load({ timeOffset: 0, duration: 0, ...lyrics });
    return plain(manager.getVisualizerLyrics()?.data ?? null);
  };
  assert.deepEqual(model({ text: '[Chorus: X]\n\n[00:01.00]Tag\r\nEnd\rLast', format: 'text' }), {
    synced: false,
    lines: ['[Chorus: X]', '', '[00:01.00]Tag', 'End', 'Last'].map(text => ({ text }))
  });
  const json = '{"synced":true,"lines":[{"time":1,"text":"A"}]}';
  for (const [text, format] of [['A\nB', 'text'], [json, 'json'], ['[00:01.00]A', 'lrc']]) {
    assert.deepEqual(model({ text: `\uFEFF${text}`, format }), model({ text, format }), format);
  }
  assert.equal(model({ text: '\uFEFF\uFEFFA', format: 'text' }).lines[0].text, '\uFEFFA',
    'only one leading BOM is stripped from plain text');
  assert.deepEqual(model({ text: '\uFEFF\uFEFF[00:01.00]A', format: 'lrc' }), {
    synced: false, lines: [{ text: '\uFEFF[00:01.00]A' }]
  }, 'the LRC parser alone strips one BOM');
});

test('synced JSON host lyrics are filtered and sorted before the upstream budgets', () => {
  const { manager, load } = createLyricsManager();
  load({ format: 'json', timeOffset: 0, duration: 0, text: JSON.stringify({ synced: true, lines: [
    { time: 3, text: 'Three' },
    { time: 1, text: 'One', words: [{ time: 1.5, text: 'ne' }, 'bad', { text: 'x' }, { time: 1, text: 'O' }] },
    { text: 'untimed' }, null, { time: 'soon', text: 'string time' }, { time: 2, text: 'Two' }
  ] }) });
  assert.deepEqual(plain(manager.getVisualizerLyrics().data), { synced: true, lines: [
    { time: 1, text: 'One', words: [{ time: 1, text: 'O' }, { time: 1.5, text: 'ne' }] },
    { time: 2, text: 'Two' }, { time: 3, text: 'Three' }
  ] });
  const lines = Array.from({ length: 2100 }, (_, index) => ({ time: 2099 - index, text: 'x' }));
  load({ format: 'json', timeOffset: 0, duration: 0, text: JSON.stringify({ synced: true, lines }) });
  const kept = manager.getVisualizerLyrics().data.lines;
  assert.equal(kept.length, 2048, 'the upstream line budget applies');
  assert.equal(kept[0].time, 0);
  assert.equal(kept.at(-1).time, 2047, 'an over-budget payload keeps the earliest cues');
});

test('the host display clock extrapolates within the cap and re-anchors on every change', () => {
  const { manager, clock, transport, load, cap } = createLyricsManager();
  assert.equal(cap, 0.2);
  load({ text: '[00:00.00]A', format: 'lrc', timeOffset: 0, duration: 0 });
  const time = now => { clock.now = now; return manager.getVisualizerLyrics().time; };
  clock.now = 1000;
  transport(48000, true);
  near(time(1000), 1);
  near(time(1100), 1.1);
  near(time(1500), 1.2, 'extrapolation is capped');
  clock.now = 2000;
  transport(48000 + 4800, true);
  near(time(2000), 1.2, 'a new value below the held display waits at the floor');
  near(time(2050), 1.2);
  near(time(2150), 1.25);
  clock.now = 2160;
  transport(48000 + 19200, true);
  near(time(2160), 1.4, 'a new forward value observed before extrapolation reaches it re-anchors exactly');
  near(time(2200), 1.44);
  clock.now = 3100;
  transport(24000, true);
  near(time(3100), 0.5, 'a backward seek resets exactly');
  near(time(3150), 0.55);
  clock.now = 3200;
  transport(24000, false);
  near(time(3200), 0.5, 'pausing returns the exact host position');
  near(time(3900), 0.5, 'a paused transport does not advance');
  clock.now = 3900;
  transport(24000, true);
  near(time(3900), 0.5, 'play start at a paused position restarts extrapolation from zero');
  near(time(3950), 0.55);
});

test('the host display clock resets for short forward seeks and same-position rate changes', () => {
  const { manager, clock, transport } = createLyricsManager();
  transport(48000, true);
  clock.now = 180;
  near(manager.getHostDisplaySeconds(), 1.18);
  transport(50400, true, 48000, 2);
  near(manager.getHostDisplaySeconds(), 1.05, 'a short forward seek discards the previous display floor');
  clock.now = 280;
  near(manager.getHostDisplaySeconds(), 1.15);
  transport(50400, true, 96000, 3);
  near(manager.getHostDisplaySeconds(), 0.525, 'a rate change re-anchors at the same project sample');
  clock.now = 380;
  near(manager.getHostDisplaySeconds(), 0.625);
  transport(50400, true, 96000, 4);
  near(manager.getHostDisplaySeconds(), 0.525, 'a discontinuity can return to the last observed sample');
});

test('jittered transport observations never step the display clock backward', () => {
  const sampleRate = 44100;
  const block = 2048;
  const latency = 512;
  const lyricsManager = createLyricsManager({ latency });
  const { manager, clock, cap } = lyricsManager;
  const transport = (samples, playing) => lyricsManager.transport(samples, playing, sampleRate);
  const blockMs = block / sampleRate * 1000;
  let position = 0;
  let anchor = 0;
  let previous = -Infinity;
  let held = 0;
  let frame = 0;
  clock.now = 0;
  transport(position, true);
  for (let index = 1; index <= 60; index++) {
    // Alternate late and early observations around the true block boundary.
    const observed = index * blockMs + (index % 2 ? 40 : 2);
    for (; frame * 1000 / 60 < observed; frame++) {
      const now = frame * 1000 / 60;
      const seconds = manager.getHostDisplaySeconds(now);
      const base = (position - latency) / sampleRate;
      const fresh = Math.max(0, base + Math.min(cap, (now - anchor) / 1000));
      if (seconds > fresh + 1e-9) held++;
      assert.ok(seconds >= previous, `frame ${frame} moved backward`);
      assert.ok(seconds <= Math.max(0, base) + cap + 1e-9, `frame ${frame} ran ahead of the host`);
      assert.equal(manager.getHostDisplaySeconds(now), seconds, 'a repeated frame time is idempotent');
      previous = seconds;
    }
    position += block;
    anchor = clock.now = observed;
    transport(position, true);
  }
  assert.ok(held > 0, 'the jittered sequence exercises the floor');
  const exact = () => Math.max(0, (position - latency) / sampleRate);
  position = 4 * block;
  clock.now += 5;
  transport(position, true);
  near(manager.getHostDisplaySeconds(clock.now), exact(), 'a backward seek is exact');
  near(manager.getHostDisplaySeconds(clock.now + 100), exact() + 0.1);
  clock.now += 100;
  transport(position, false);
  near(manager.getHostDisplaySeconds(clock.now), exact(), 'a play-to-pause edge is exact');
  transport(position, true);
  near(manager.getHostDisplaySeconds(clock.now + 100), exact() + 0.1);
  manager.dspPipelineLatencySamples = latency + sampleRate / 10;
  near(manager.getHostDisplaySeconds(clock.now + 100), exact() - 0.1 + 0.1,
    'a latency change applies its shift exactly');
});

test('lyrics and the Counter read one display clock with or without lyrics loaded', () => {
  const withLyrics = createLyricsManager({ latency: 960 });
  const withoutLyrics = createLyricsManager({ latency: 960 });
  withLyrics.load({ text: '[00:01.00]A', format: 'lrc', timeOffset: 0.25, duration: 30 });
  for (const { manager } of [withLyrics, withoutLyrics]) assert.equal(manager.getHostDisplaySeconds(70), null);
  for (const { clock, transport } of [withLyrics, withoutLyrics]) {
    clock.now = 0;
    transport(96000, true);
    clock.now = 70;
  }
  const display = withoutLyrics.manager.getHostDisplaySeconds(70);
  near(display, (96000 - 960) / 48000 + 0.07);
  assert.equal(withLyrics.manager.getHostDisplaySeconds(70), display);
  near(withLyrics.manager.getVisualizerLyrics().time, display - 0.25);
});

test('real upstream spectrum button renders native After and Compare PCM with no DSP packet', async () => {
  const fixture = createNativePort();
  const { context, port, node, hostCalls } = fixture;
  const poll = installSpectrumPolling(fixture);
  const h = createOverlayHarness();
  installThemePaletteStub(h.window);
  h.window.workletNode = node;
  h.window.audioManager = port.owner;
  port.owner.pipelineA = [h.plugin];
  const { instance } = h.attach();
  const hostCall = context.window.__effetuneHostCall;
  let mode = 'after';
  context.window.__effetuneHostCall = (type, payload) => type === 'telemetry/read'
    ? Promise.resolve({ bytes: 0, spectrumOverlays: [spectrumFrame(mode)] }) : hostCall(type, payload);
  assert.equal(instance.mode, 'off');
  instance.button.listeners.get('click')();
  await port.spectrumRequests;
  assert.equal(hostCalls.at(-1).payload.enabled, true);
  assert.equal(hostCalls.at(-1).payload.mode, 'after');
  await poll();
  h.frame();
  assert.ok(instance.levels[0] < -6 && instance.levels[0] > -6.03);
  assert.equal(instance.inputLevels, null);
  assert.equal(instance.canvas.strokeStyles.at(-1), 'stub:graph-overlay-after');
  instance.button.listeners.get('click')();
  mode = 'compare';
  await port.spectrumRequests;
  await poll();
  h.frame();
  assert.ok(instance.inputLevels[0] > -.01);
  assert.ok(instance.levels[0] < -6 && instance.levels[0] > -6.03);
  assert.equal(instance.canvas.strokeStyles.at(-1), 'stub:graph-overlay-compare');
  instance.button.listeners.get('click')();
  await port.spectrumRequests;
  assert.equal(hostCalls.at(-1).payload.enabled, false);
  assert.equal(instance.mode, 'off');
  assert.equal(instance.canvas, null);
  assert.equal(port.spectrumTaps.size, 0);
  instance.dispose();
  port.close();
});

test('Peak Hold retains and decays both native PCM spectra and clears when disabled', async () => {
  const { port, node } = createNativePort();
  const h = createOverlayHarness();
  installThemePaletteStub(h.window);
  h.window.workletNode = node;
  h.window.audioManager = port.owner;
  port.owner.pipelineA = [h.plugin];
  const { instance } = h.attach();
  try {
    instance.setMode('compare');
    await port.spectrumRequests;
    h.overlay.setSettings({ quality: 'normal', peakHold: true });
    port.dispatchSpectrumOverlays([spectrumFrame('compare')], port.spectrumRevision);
    h.frame();
    const inputPeak = instance.inputPeaks[0];
    const outputPeak = instance.peaks[0];
    assert.ok(Math.abs(inputPeak) < .01);
    assert.ok(Math.abs(outputPeak + 6.0206) < .01);
    h.advance(84);
    port.dispatchSpectrumOverlays([spectrumFrame('compare', 7, .005)], port.spectrumRevision);
    h.frame();
    assert.ok(Math.abs(instance.inputPeaks[0] - inputPeak + 2) < .01);
    assert.ok(Math.abs(instance.peaks[0] - outputPeak + 2) < .01);
    assert.ok(instance.levels[0] < -46);
    h.overlay.setSettings({ peakHold: false });
    assert.equal(instance.peaks, null);
    assert.equal(instance.inputPeaks, null);
  } finally { instance.dispose(); port.close(); }
});

test('native HQ subscriptions decode analyzed spectra and preserve timing without a DSP packet', async () => {
  const fixture = createNativePort();
  const { context, port, node, hostCalls } = fixture;
  const poll = installSpectrumPolling(fixture);
  const h = createOverlayHarness();
  installThemePaletteStub(h.window);
  h.window.workletNode = node;
  h.window.audioManager = port.owner;
  port.owner.pipelineA = [h.plugin];
  // The contract provider belongs to upstream. Verify that the bridge delegates
  // validation before it publishes either analysis array to the overlay.
  const timing = { version: 1, generation: 3, frameIndex: 2, captureEndFrame: 24000,
    windowAgeFrames: 8192, completionFrames: 2096, tapDelayFrames: 192 };
  let validations = 0;
  context.SpectrumTapContract = { valid(value) { validations++; return value === timing; } };
  const encode = level => Buffer.from(new Float32Array(2048).fill(level).buffer).toString('base64');
  const spectrum = level => ({ current: encode(level), peaks: encode(level + 2), validCellCount: 1900 });
  const frame = { spectrumPluginId: 7, quality: 'hq', mode: 'compare', sampleRate: 48000,
    endFrame: timing.captureEndFrame, timing, inputSpectrum: spectrum(-12), outputSpectrum: spectrum(-18) };
  const hostCall = context.window.__effetuneHostCall;
  context.window.__effetuneHostCall = (type, payload) => type === 'telemetry/read'
    ? Promise.resolve({ bytes: 0, spectrumOverlays: [frame] }) : hostCall(type, payload);
  const { instance } = h.attach();
  const delivered = [];
  port.addEventListener('message', event => { if (event.data.type === 'spectrumOverlay') delivered.push(event.data); });
  try {
    h.overlay.setSettings({ quality: 'hq', peakHold: true });
    instance.setMode('compare');
    await port.spectrumRequests;
    assert.equal(hostCalls.at(-1).payload.quality, 'hq');
    await poll();
    h.frame();
    assert.equal(validations, 1);
    assert.equal(delivered[0].timing, timing);
    assert.equal(instance.levels[100], -18);
    assert.equal(instance.inputLevels[100], -12);
    assert.equal(instance.peaks[100], -16);
    assert.equal(instance.inputPeaks[100], -10);
    port.dispatchSpectrumOverlays([{ ...frame, timing: { ...timing, version: 99 } },
      { ...frame, outputSpectrum: { ...frame.outputSpectrum, current: 'bad' } },
      { ...frame, inputSpectrum: undefined }], port.spectrumRevision);
    assert.equal(delivered.length, 1);
    h.overlay.setSettings({ quality: 'normal' });
    await port.spectrumRequests;
    port.dispatchSpectrumOverlays([frame], port.spectrumRevision);
    assert.equal(delivered.length, 1, 'an old HQ reply cannot reach a Normal subscription');
  } finally { instance.dispose(); port.close(); }
});

test('spectrum suspension, A/B membership and removal never deliver stale or misrouted PCM', async () => {
  const fixture = createNativePort();
  const { context, port, hostCalls } = fixture;
  const poll = installSpectrumPolling(fixture);
  port.owner.pipelineA = [{ id: 7 }];
  port.owner.pipelineB = [{ id: 8 }];
  const received = [];
  port.addEventListener('message', event => received.push(event.data));
  await port.postMessage({ type: 'setSpectrumTap', pluginId: 7, enabled: true, mode: 'compare' });
  const generation = port.spectrumRevision;
  context.document.hidden = true;
  context.document.dispatch('visibilitychange');
  await port.spectrumRequests;
  assert.equal(hostCalls.filter(call => call.type === 'spectrum/setTap').at(-1).payload.enabled, false);
  port.dispatchSpectrumOverlays([spectrumFrame('compare')], generation);
  assert.equal(received.length, 0);
  context.document.hidden = false;
  context.document.dispatch('visibilitychange');
  await port.spectrumRequests;
  assert.equal(hostCalls.at(-1).payload.enabled, true);
  port.owner.currentPipeline = 'B';
  port.synchronizeSpectrumTaps();
  await port.spectrumRequests;
  port.dispatchSpectrumOverlays([spectrumFrame('compare')], port.spectrumRevision);
  assert.equal(received.length, 0);
  assert.equal(hostCalls.at(-1).payload.enabled, false);
  port.owner.currentPipeline = 'A';
  port.synchronizeSpectrumTaps();
  await port.spectrumRequests;
  const hostCall = context.window.__effetuneHostCall;
  let finishPoll;
  context.window.__effetuneHostCall = (type, payload) => type === 'telemetry/read'
    ? new Promise(resolve => { finishPoll = resolve; }) : hostCall(type, payload);
  const pendingPoll = poll();
  await port.postMessage({ type: 'setSpectrumTap', pluginId: 7, enabled: false });
  await port.postMessage({ type: 'setSpectrumTap', pluginId: 7, enabled: true, mode: 'compare' });
  finishPoll({ bytes: 0, spectrumOverlays: [spectrumFrame('compare')] });
  await pendingPoll;
  assert.equal(received.length, 0, 'an old poll cannot reappear after Off then Compare');
  let finishEnable;
  context.window.__effetuneHostCall = (type, payload) => {
    if (type === 'spectrum/setTap') return new Promise(resolve => { finishEnable = resolve; });
    if (type === 'telemetry/read') return new Promise(resolve => { finishPoll = resolve; });
    return hostCall(type, payload);
  };
  port.synchronizeSpectrumTaps(true);
  const duringConfiguration = poll();
  await Promise.resolve();
  finishEnable({ ok: true });
  await port.spectrumRequests;
  finishPoll({ bytes: 0, spectrumOverlays: [spectrumFrame('compare')] });
  await duringConfiguration;
  assert.equal(received.length, 0, 'polls issued before tap acknowledgement cannot become fresh when the reply arrives');
  context.window.__effetuneHostCall = hostCall;
  port.dispatchSpectrumOverlays([spectrumFrame('after'), spectrumFrame('compare', 8),
    { ...spectrumFrame('compare'), outputBuffer: 'bad' }, spectrumFrame('compare')], port.spectrumRevision);
  assert.equal(received.length, 1);
  assert.ok(received[0].inputBuffer instanceof Float32Array);
  port.owner.pipelineA = [];
  port.synchronizeSpectrumTaps(true);
  await port.spectrumRequests;
  assert.equal(port.spectrumTaps.size, 0);
  assert.equal(hostCalls.at(-1).payload.enabled, false);
  port.close();
});

test('an explicit plugin reset flushes its pending parameter edit before native reset', async () => {
  const { port, hostCalls } = createNativePort();
  port.owner.preserveReadyNativePipelineDuringStartup = false;
  const plugin = { id: 7, type: 'VolumePlugin', parameters: { vl: -6 } };
  port.owner.pipelineA.push(plugin);
  const pending = port.postMessage({ type: 'updatePlugin', plugin });
  await port.postMessage({ type: 'resetPluginState', pluginId: 7 });
  await pending;
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin', 'pipeline/resetPluginState']);
  assert.equal(hostCalls[0].payload.plugin.id, 7);
  assert.equal(hostCalls[1].payload.pluginId, 7);
});

test('frequency audition forwards start, retune and stop and ends on editor teardown', async () => {
  const { context, hostCalls, port } = createNativePort();
  for (const frequency of [440, 880, null]) {
    await port.postMessage({ type: 'frequencyPreview', frequency });
    assert.equal(hostCalls.at(-1).type, 'audio/frequencyPreview');
    assert.equal(hostCalls.at(-1).payload.frequency, frequency);
    assert.equal(hostCalls.at(-1).payload.sound, 'sine');
  }
  for (const sound of ['bandpassNoise', 'sine', 'unsupported', null]) {
    await port.postMessage({ type: 'frequencyPreview', frequency: 1000, sound });
    assert.equal(hostCalls.at(-1).payload.sound, sound === 'bandpassNoise' ? sound : 'sine');
  }
  for (const teardown of [
    () => context.window.dispatch('pagehide'),
    () => context.document.dispatch('visibilitychange'),
    () => port.close()
  ]) {
    await port.postMessage({ type: 'frequencyPreview', frequency: 1000 });
    teardown();
    assert.equal(hostCalls.filter(call => call.type === 'audio/frequencyPreview').at(-1).payload.frequency, null);
  }
});

test('visualizer sources preserve packed parameters, channels and tap identity and clear explicitly', async () => {
  const { context, hostCalls, node, port } = createNativePort();
  const descriptor = {
    tapId: 0xf0000000, type: 'SpectrumAnalyzerPlugin', channel: '34',
    params: new Float32Array([12, -96, 1]), paramsHash: 0xfedcba98, gain: 2
  };
  await port.postMessage({ type: 'setVisualizerSources', sources: [descriptor] });
  const request = hostCalls.at(-1);
  assert.equal(request.type, 'visualizer/setSources');
  const received = JSON.parse(JSON.stringify(request.payload.sources[0]));
  assert.deepEqual(received, { ...descriptor, params: [12, -96, 1] });
  await port.postMessage({ type: 'setVisualizerSources', sources: [] });
  assert.equal(hostCalls.at(-1).type, 'visualizer/setSources');
  assert.equal(hostCalls.at(-1).payload.sources.length, 0);
  await port.postMessage({ type: 'setVisualizerSources', sources: [descriptor] });
  port.owner.nativeNode = node;
  port.owner._dspCapabilitiesByNode = new Map();
  port.owner.nativeContextGeneration = 1;
  port.owner.dispatchEvent = () => {};
  vm.runInNewContext(`this.applyReadiness = (class { ${readinessMethod} }).prototype.applyNativeReadiness;`, context);
  context.applyReadiness.call(port.owner, { dspReady: true, contextGeneration: 1 });
  assert.equal(port.owner._dspCapabilitiesByNode.has(node), true);
  context.applyReadiness.call(port.owner, { dspReady: false, contextGeneration: 1 });
  assert.equal(port.owner._dspCapabilitiesByNode.has(node), false);
  context.window.dispatch('pagehide');
  assert.equal(hostCalls.at(-1).payload.sources.length, 0);
  await port.postMessage({ type: 'setVisualizerSources', sources: [descriptor] });
  port.close();
  assert.equal(hostCalls.at(-1).payload.sources.length, 0);
});

test('native payload carries upstream execution capabilities without persisting context', () => {
  const { context } = createNativePort();
  class ConstrainedPlugin {
    static executionCapabilities = Object.freeze({
      requiresWasm: true,
      supportedSampleRates: Object.freeze([48000]),
      supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });
  }
  const logical = Object.assign(new ConstrainedPlugin(), {
    id: 91,
    name: 'Constrained',
    channel: 'A'
  });
  const payload = {
    id: 91,
    type: 'ConstrainedPlugin',
    parameters: { amount: 0.75 },
    wasmParams: new Float32Array([0.75]),
    wasmParamsHash: 123
  };
  const owner = { getCurrentPipeline: () => [logical] };
  const normalized = context.normalizePlugin(payload, owner);
  assert.deepEqual(Array.from(normalized.executionCapabilities.supportedSampleRates), [48000]);
  assert.deepEqual(Array.from(normalized.executionCapabilities.supportedChannelModes),
    ['mono', 'stereo-pair']);
  assert.equal(Object.hasOwn(normalized, 'executionSupported'), false,
    'contextual admission remains native and transient');
  assert.deepEqual({ ...normalized.parameters }, { amount: 0.75, _uiCollapsed: false, _uiLocked: false });
  assert.deepEqual(Array.from(normalized.wasmParams), [0.75],
    'admission never destroys the logical or packed state');

  class RoomEqPlugin {}
  const compatibilityLogical = Object.assign(new RoomEqPlugin(), { id: 92, channel: null });
  owner.getCurrentPipeline = () => [compatibilityLogical];
  const compatibilityPayload = context.normalizePlugin({
    id: 92,
    type: 'RoomEqPlugin',
    parameters: {},
    wasmParams: new Float32Array(),
    wasmParamsHash: 456
  }, owner);
  assert.deepEqual(Array.from(compatibilityPayload.executionCapabilities.supportedSampleRates),
    [44100, 48000, 88200, 96000, 176400, 192000],
    'legacy declarations remain sourced from the upstream compatibility table');
});

test('native rebuilds and updates preserve serializable state alongside live DSP parameters', async () => {
  const { hostCalls, port } = createNativePort();
  const rows = [
    { key: 'first', label: 'First', mr: [1], mt: [2] },
    { key: 'second', label: 'Second', mr: [3], mt: [] }
  ];
  const headphone = {
    id: 91, enabled: true, selectedMeasurements: rows,
    getParameters: () => ({ ca: 75, liveOnly: true }),
    getSerializableParameters() {
      return { ca: 50, ib: 1, ob: 2, ch: 'A',
        ...(this.selectedMeasurements.length > 0 && { selectedMeasurements: this.selectedMeasurements }) };
    },
    getWorkletPluginData(parameters = this.getParameters()) {
      return { id: this.id, type: 'HeadphoneEQPlugin', parameters, wasmParams: new Float32Array([75]) };
    }
  };
  const hosted = {
    id: 92, enabled: true, st: 'AP8=',
    getParameters: () => ({ sh: 'snapshot' }),
    getSerializableParameters() { return { st: this.st, ...this.getParameters() }; },
    getWorkletPluginData(parameters = this.getParameters()) {
      return { id: this.id, type: 'Vst3Plugin', parameters };
    }
  };
  port.owner.pipelineA = [headphone, hosted];
  try {
    await port.postMessage({ type: 'updatePlugins', plugins: [
      headphone.getWorkletPluginData(), hosted.getWorkletPluginData()
    ] });
    const [{ parameters, wasmParams }, hostedPayload] = hostCalls.find(
      call => call.type === 'pipeline/rebuild').payload.plugins;
    assert.deepEqual(parameters.selectedMeasurements, rows);
    assert.deepEqual({ ...parameters }, {
      selectedMeasurements: rows, ca: 75, liveOnly: true, _uiCollapsed: false, _uiLocked: false
    });
    assert.deepEqual(Array.from(wasmParams), [75]);
    assert.equal(hostedPayload.parameters.st, 'AP8=');
    assert.equal(hostedPayload.parameters.sh, 'snapshot');

    headphone.selectedMeasurements = [];
    hosted.st = '';
    for (const plugin of [headphone, hosted]) {
      const updated = port.postMessage({ type: 'updatePlugin', plugin: plugin.getWorkletPluginData() });
      port.flushPluginUpdates();
      await updated;
    }
    const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
    assert.equal(updates.length, 2);
    assert.deepEqual(Array.from(updates[0].payload.plugin.parameters.selectedMeasurements), []);
    assert.equal(updates[1].payload.plugin.parameters.st, '');
  } finally {
    port.close();
  }
});

test('effect panel state reaches native updates and history images for both A/B pipelines', async () => {
  const { context, hostCalls, port } = createNativePort();
  const start = source.indexOf('  serializePipeline(');
  const end = source.indexOf('\n  synchronizeNativeAssetMembership()', start);
  vm.runInNewContext(`this.Manager = class {${source.slice(start, end)}\n};`, context);
  const createPlugin = id => ({ id, name: 'DC Offset', type: 'DCOffsetPlugin', enabled: true,
    _uiLocked: true, _uiCollapsed: true, parameters: { of: .25 },
    getParameters() { return this.parameters; },
    setEnabled(value) { this.enabled = value; },
    setParameters(parameters) { this.parameters = parameters; },
    getWorkletPluginData(parameters) { return { id: this.id, type: this.type, enabled: this.enabled, parameters }; }
  });
  const a = createPlugin(17), b = createPlugin(42);
  const manager = Object.assign(new context.Manager(), port.owner, { nativePort: port,
    pipelineA: [a], pipelineB: [b], seedRestoredAutomationBaseline() {} });
  port.owner = manager;
  try {
    for (const [pipeline, plugin] of [['A', a], ['B', b]]) {
      manager.currentPipeline = pipeline;
      for (const locked of [true, false]) {
        plugin._uiLocked = locked;
        plugin._uiCollapsed = locked;
        manager.persistPluginUIState();
        port.flushPluginUpdates();
        const update = hostCalls.at(-1);
        assert.equal(update.type, 'pipeline/updatePlugin', 'panel gestures never rebuild the pipeline');
        assert.equal(update.payload.pipeline, pipeline);
        assert.deepEqual(Array.from(update.payload.automationEdits), [], 'panel state creates no DSP automation gesture');
        const restored = createPlugin(plugin.id);
        applySerializedState(restored, update.payload.plugin);
        assert.equal(restored._uiLocked, locked, 'native state image restores lock and explicitly clears it');
        assert.equal(restored._uiCollapsed, locked, 'native state image restores collapse and explicitly clears it');
        assert.deepEqual({ ...restored.parameters }, { of: .25 }, 'UI fields never enter effect parameters');
      }
    }
    a._uiLocked = true;
    b._uiCollapsed = true;
    await manager.synchronizeHistoryState();
    const restore = hostCalls.at(-1);
    assert.equal(restore.type, 'pipeline/restoreHistory');
    assert.equal(restore.payload.pipelineA[0].parameters._uiLocked, true);
    assert.equal(restore.payload.pipelineA[0].parameters._uiCollapsed, false);
    assert.equal(restore.payload.pipelineB[0].parameters._uiLocked, false);
    assert.equal(restore.payload.pipelineB[0].parameters._uiCollapsed, true);
  } finally { port.close(); }
});

test('native pipeline images resolve parameters at the current output width', () => {
  const { context, port } = createNativePort();
  const serializeStart = source.indexOf('  serializePipeline(');
  const serializeEnd = source.indexOf('\n  synchronizeHistoryState()', serializeStart);
  assert.notEqual(serializeStart, -1, 'AudioManager.serializePipeline is missing');
  assert.notEqual(serializeEnd, -1, 'AudioManager.serializePipeline boundary is missing');
  vm.runInNewContext(
    `this.Manager = class {${source.slice(serializeStart, serializeEnd)}\n};`, context);

  const optionsSeen = [];
  const plugin = {
    id: 93,
    type: 'RoomEqPlugin',
    name: 'Room EQ',
    enabled: true,
    getParameters(options) {
      optionsSeen.push({ ...options });
      return { outputChannels: options.outputChannelCount };
    }
  };
  const manager = new context.Manager();
  const nativeNode = {};
  Object.assign(manager, {
    audioContext: { sampleRate: 96000, destination: { channelCount: 1 } },
    nativeNode,
    workletNode: nativeNode,
    pipelineA: [plugin],
    pipelineB: []
  });
  port.owner = manager;

  for (const outputChannelCount of [1, 4, 8]) {
    manager.audioContext.destination.channelCount = outputChannelCount;
    const [serialized] = manager.serializePipeline(manager.pipelineA);
    const queued = port.serializeQueuedPlugin('A', plugin.id);
    assert.equal(serialized.parameters.outputChannels, outputChannelCount);
    assert.equal(queued.parameters.outputChannels, outputChannelCount);
    assert.equal(manager.outputChannelCount, outputChannelCount,
      'the adapter exposes the same width that parameter serialization uses');
    assert.equal(nativeNode.channelCount, outputChannelCount,
      'the worklet compatibility surface exposes the current host width');
  }
  assert.deepEqual(optionsSeen.map(options => ({
    sampleRate: options.sampleRate,
    outputChannelCount: options.outputChannelCount,
    commitSampleRate: options.commitSampleRate
  })), [
    { sampleRate: 96000, outputChannelCount: 1, commitSampleRate: true },
    { sampleRate: 96000, outputChannelCount: 1, commitSampleRate: true },
    { sampleRate: 96000, outputChannelCount: 4, commitSampleRate: true },
    { sampleRate: 96000, outputChannelCount: 4, commitSampleRate: true },
    { sampleRate: 96000, outputChannelCount: 8, commitSampleRate: true },
    { sampleRate: 96000, outputChannelCount: 8, commitSampleRate: true }
  ]);
});

// A bridge that never answers the request a gesture travelled in. Nothing is
// waiting on that answer any more -- the value is the plug-in's own from the
// moment it is sent -- so silence must simply leave everything where it is.
function silenceAutomationEdits({ context, hostCalls }) {
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    return type === 'pipeline/updatePlugin' ? new Promise(() => {}) : { ok: true };
  };
}

// A gesture travels inside the plug-in update that carries the image it belongs
// to, so the gestures a frame published are read back out of that one payload.
function automationEditPayloads(hostCalls) {
  return hostCalls.flatMap(call => call.type === 'pipeline/updatePlugin'
    ? (call.payload.automationEdits || []) : []);
}

test('native performance status drives the upstream latency and CPU events', () => {
  const methodStart = source.indexOf('  applyNativePerformanceStatus(info, dispatch = true)');
  const methodEnd = source.indexOf('\n  async rebuildPipeline()', methodStart);
  assert.notEqual(methodStart, -1, 'native performance status adapter is missing');
  assert.notEqual(methodEnd, -1, 'native performance status adapter boundary is missing');
  const context = {};
  vm.runInNewContext(`this.Manager = class {${source.slice(methodStart, methodEnd)}\n${readinessMethod}\n};`, context);
  const events = [];
  const manager = new context.Manager();
  Object.assign(manager, {
    audioContext: { sampleRate: 48000 },
    getTotalPipelineLatencySamples() { return this.dspPipelineLatencySamples; },
    lastDispatchedNativeLatencySamples: null,
    lastDispatchedNativeLatencyCompensated: null,
    lastDispatchedPipelineCpuAveragePercent: null,
    dispatchEvent(type, payload) { events.push({ type, payload }); }
  });

  manager.applyNativePerformanceStatus({
    latencySamples: 384,
    processingLatencySamples: 8320,
    latencyCompensated: false,
    pipelineCpuAverage: 12.5
  }, false);
  assert.equal(manager.dspPipelineLatencySamples, 8320,
    'the display follows the current DSP image while host PDC is deferred');
  assert.equal(manager.dspPipelineLatencyCompensated, false);
  assert.equal(manager.pipelineCpuAveragePercent, 12.5);
  assert.deepEqual(events, [], 'startup status is retained until UI listeners exist');

  manager.applyNativePerformanceStatus({
    latencySamples: 384,
    processingLatencySamples: 8320,
    latencyCompensated: false,
    pipelineCpuAverage: 12.5
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'dspLatency');
  assert.deepEqual({ ...events[0].payload }, {
    type: 'dspLatency', samples: 8320, totalSamples: 8320,
    sampleRate: 48000, compensated: false
  });
  assert.equal(events[1].type, 'pipelineCpuUsage');
  assert.deepEqual({ ...events[1].payload }, { average: 12.5 });

  manager.applyNativePerformanceStatus({
    latencySamples: 384,
    processingLatencySamples: 8320,
    latencyCompensated: false,
    pipelineCpuAverage: 12.5
  });
  assert.equal(events.length, 2, 'unchanged telemetry does not redraw the status line');

  manager.applyNativePerformanceStatus({ latencySamples: 384, pipelineCpuAverage: 12.5 });
  assert.equal(manager.dspPipelineLatencySamples, 384,
    'older native responses still fall back to their reported latency');
  assert.equal(manager.dspPipelineLatencyCompensated, true);
  assert.equal(events.length, 3);
  assert.equal(events[2].payload.totalSamples, 384,
    'legacy native responses publish the total latency consumed by the upstream UI');
});

test('native execution states carry the engine rate for F0 Saturation latency through the worklet route', async () => {
  const methodStart = source.indexOf('  applyNativeExecutionStates(states)');
  const methodEnd = source.indexOf('\n  async rebuildPipeline()', methodStart);
  assert.notEqual(methodStart, -1, 'native execution-state adapter is missing');
  assert.notEqual(methodEnd, -1, 'native execution-state adapter boundary is missing');
  const context = {};
  vm.runInNewContext(`this.Manager = class {${source.slice(methodStart, methodEnd)}\n};`, context);
  const messages = [];
  const manager = new context.Manager();
  const nativeNode = {};
  Object.assign(manager, {
    nativeNode,
    audioContext: { sampleRate: 96000 },
    hostTransport: { sampleRate: 48000 },
    nativeExecutionStateGeneration: 3,
    _resetDspExecutionStateSnapshot() { messages.push({ reset: true }); },
    handleWorkletMessage(event, node) { messages.push({ data: event.data, node }); }
  });

  manager.applyNativeExecutionStates([
    { pluginId: 17, pluginType: 'F0SaturationPlugin', state: 'active' },
    {
      pluginId: 18,
      pluginType: 'SWRadioSimulatorPlugin',
      state: 'bypassed',
      reason: 'unsupportedSampleRate'
    },
    { pluginId: 'invalid', pluginType: 'TubeSimulatorPlugin', state: 'active' }
  ]);

  assert.deepEqual(messages.map(message => message.reset === true ? { reset: true } : ({
    data: { ...message.data },
    nativeNode: message.node === nativeNode
  })), [
    { reset: true },
    {
      data: {
        type: 'dspExecutionState',
        pluginId: 17,
        pluginType: 'F0SaturationPlugin',
        state: 'active',
        sampleRate: 96000,
        generation: 4
      },
      nativeNode: true
    },
    {
      data: {
        type: 'dspExecutionState',
        pluginId: 18,
        pluginType: 'SWRadioSimulatorPlugin',
        state: 'bypassed',
        sampleRate: 96000,
        generation: 4,
        reason: 'unsupportedSampleRate'
      },
      nativeNode: true
    }
  ]);

  const window = { audioManager: manager };
  const f0 = await readFile(path.join(projectRoot, 'external/effetune/plugins/saturation/f0_saturation.js'), 'utf8');
  vm.runInNewContext(f0, { window, PluginBase: class { registerProcessor() {} } });
  const effect = Object.assign(new window.F0SaturationPlugin(), { id: 17, _status: {} });
  effect.onMessage({ ...messages[1].data, validated: true });
  assert.equal(effect._status.textContent, 'Latency: 220.6 ms');
});

test('native Tube fault snapshots use the real upstream validator and HUD across recovery and editor lifecycle', async () => {
  const upstreamAudio = await readFile(path.join(projectRoot, 'external/effetune/js/audio-manager.js'), 'utf8');
  const tubeSource = await readFile(path.join(projectRoot, 'external/effetune/plugins/saturation/tube_simulator.js'), 'utf8');
  const dispatcher = upstreamAudio.slice(upstreamAudio.indexOf('    handleWorkletMessage('),
    upstreamAudio.indexOf('    updateExposedProperties()', upstreamAudio.indexOf('    handleWorkletMessage(')));
  const receiver = tubeSource.slice(tubeSource.indexOf('    onMessage(message)'),
    tubeSource.indexOf('    _hudViewAvailable(', tubeSource.indexOf('    onMessage(message)')));
  const hud = tubeSource.slice(tubeSource.indexOf('    _hudStatusText()'), tubeSource.indexOf('    _safetyReductionDb()'));
  const adapter = source.slice(source.indexOf('  applyNativeRuntimeEvents('), source.indexOf('  applyNativeExecutionStates('));
  const create = () => {
    const fixture = createNativePort();
    const poll = installSpectrumPolling(fixture);
    const { context, node, port } = fixture;
    vm.runInNewContext(`this.RuntimeManager = class { ${adapter}\n${dispatcher} };\n` +
      `this.TubeSimulatorPlugin = class TubeSimulatorPlugin { ${receiver}\n${hud} };`, context);
    const plugin = new context.TubeSimulatorPlugin();
    Object.assign(plugin, { id: 7, enabled: true, _sectionEnabled: true, _powerUiEnabled: true,
      executionStateReceived: true, executionState: { state: 'active' }, hudView: 'driver',
      circuitFault: { latched: false, cause: 'none' }, ensureDspTelemetrySubscription() {},
      _safetyReductionDb() { return 0; }, _refreshHudState() { this.hudText = this._hudStatusText(); } });
    const events = [];
    Object.assign(port.owner, { nativeNode: node, pipelineA: [plugin], pipelineB: [],
      _dspRuntimeEventsByNode: new WeakMap(), _getPrimaryWorkletNode: () => node,
      _handleSfzRuntimeMessage: () => false,
      _isActiveDspWorklet: candidate => candidate === node,
      handleWorkletMessage: context.RuntimeManager.prototype.handleWorkletMessage,
      applyNativeRuntimeEvents: context.RuntimeManager.prototype.applyNativeRuntimeEvents,
      dispatchEvent: (type, data) => events.push({ type, data }) });
    return { ...fixture, poll, plugin, events };
  };
  const snapshot = (instanceEpoch, generation, latched = false, cause = 'none') => ({
    type: 'tubeSimulatorCircuitFault', pluginId: 7, pluginType: 'TubeSimulatorPlugin',
    instanceEpoch, generation, latched, cause
  });
  const first = create();
  let current = snapshot(1, 0);
  first.context.window.__effetuneHostCall = async () => ({ bytes: 0, runtimeEvents: [current] });
  await first.poll();
  assert.match(first.plugin.hudText, /is active/);
  current = snapshot(1, 1, true, 'feedbackOscillation');
  await first.poll();
  assert.match(first.plugin.hudText, /feedback oscillation.*bypassed/);
  assert.equal(first.events.at(-1).data.validated, true);
  await first.poll();
  assert.equal(first.events.length, 2, 'complete snapshot duplicates do not redraw the HUD');
  const reopened = create();
  reopened.context.window.__effetuneHostCall = async () => ({ bytes: 0, runtimeEvents: [current] });
  await reopened.poll();
  assert.equal(reopened.plugin.circuitFault.latched, true, 'a reopened editor receives an already latched fault');
  current = snapshot(2, 0);
  first.context.document.hidden = true;
  first.port.owner.lastHiddenContextPoll = 0;
  await first.poll();
  assert.equal(first.plugin.circuitFault.latched, false, 'host/getInfo snapshots clear a recreated circuit while hidden');
  assert.match(first.plugin.hudText, /is active/);
  first.context.document.hidden = false;
  first.port.owner.telemetryWasHidden = false;
  current = snapshot(1, 99, true, 'processingSafetyFailure');
  await first.poll();
  assert.equal(first.plugin.circuitFault.latched, false, 'a prior native epoch cannot relatch the current circuit');
  current = snapshot(2, 1, true, 'processingSafetyFailure');
  await first.poll();
  assert.match(first.plugin.hudText, /could not be processed safely/);
  let finish;
  first.context.window.__effetuneHostCall = () => new Promise(resolve => { finish = resolve; });
  const pending = first.poll();
  first.port.owner.currentPipeline = 'B';
  finish({ bytes: 0, runtimeEvents: [snapshot(2, 2)] });
  await pending;
  assert.equal(first.plugin.circuitFault.latched, true, 'a late A response does not update inactive A');
  first.port.owner.currentPipeline = 'A';
  const reusedId = new first.context.TubeSimulatorPlugin();
  Object.assign(reusedId, first.plugin, { circuitFault: { latched: false, cause: 'none' } });
  const replacing = first.poll();
  first.port.owner.pipelineA = [reusedId];
  finish({ bytes: 0, runtimeEvents: [snapshot(2, 3, true, 'processingSafetyFailure')] });
  await replacing;
  assert.equal(reusedId.circuitFault.latched, false, 'a stale poll cannot target a replacement JS object with the same ID');
  first.context.window.__effetuneHostCall = async () => ({ bytes: 0, runtimeEvents: [snapshot(3, 0)] });
  await first.poll();
  assert.match(reusedId.hudText, /is active/);
  first.port.close();
  reopened.port.close();
});

test('native Adaptive Prediction faults use upstream validation and reject stale pipeline snapshots', async () => {
  const upstreamAudio = await readFile(path.join(projectRoot, 'external/effetune/js/audio-manager.js'), 'utf8');
  const pluginSource = await readFile(path.join(projectRoot,
    'external/effetune/plugins/resonator/adaptive_prediction_effect.js'), 'utf8');
  const dispatcher = upstreamAudio.slice(upstreamAudio.indexOf('    handleWorkletMessage('),
    upstreamAudio.indexOf('    updateExposedProperties()', upstreamAudio.indexOf('    handleWorkletMessage(')));
  const receiver = pluginSource.slice(pluginSource.indexOf('    onMessage(message)'),
    pluginSource.indexOf('    getParameters()', pluginSource.indexOf('    onMessage(message)')));
  const adapter = source.slice(source.indexOf('  applyNativeRuntimeEvents('), source.indexOf('  applyNativeExecutionStates('));
  const { context, node, port } = createNativePort();
  vm.runInNewContext(`this.RuntimeManager = class { ${adapter}\n${dispatcher} };\n` +
    `this.AdaptivePredictionEffectPlugin = class AdaptivePredictionEffectPlugin { ${receiver} };`, context);
  const plugin = new context.AdaptivePredictionEffectPlugin();
  Object.assign(plugin, { id: 7, predictionFault: false, executionState: { state: 'active' },
    _statusElement: { textContent: '', hidden: true } });
  const manager = new context.RuntimeManager();
  const events = [];
  Object.assign(manager, { nativeNode: node, pipelineA: [plugin], pipelineB: [], currentPipeline: 'A',
    getCurrentPipeline() { return this.currentPipeline === 'A' ? this.pipelineA : this.pipelineB; },
    _dspRuntimeEventsByNode: new WeakMap(), _getPrimaryWorkletNode: () => node,
    _handleSfzRuntimeMessage: () => false,
    _isActiveDspWorklet: candidate => candidate === node,
    dispatchEvent: (type, data) => events.push({ type, data }) });
  const fault = { type: 'adaptivePredictionFault', pluginId: 7,
    pluginType: 'AdaptivePredictionEffectPlugin', instanceEpoch: 1, generation: 1,
    latched: true, cause: 'numericalFailure' };
  manager.applyNativeRuntimeEvents([{ ...fault, cause: 'feedbackOscillation' }], [plugin]);
  assert.equal(events.length, 0, 'upstream rejects another effect fault cause');
  manager.applyNativeRuntimeEvents([fault], [plugin]);
  assert.equal(plugin.predictionFault, true);
  assert.match(plugin._statusElement.textContent, /Press Reset/);
  assert.equal(events.at(-1).data.validated, true);
  manager.applyNativeRuntimeEvents([fault, { ...fault, generation: 0 }], [plugin]);
  assert.equal(events.length, 1, 'duplicates and stale generations do not redraw');
  const recovery = { ...fault, instanceEpoch: 2, generation: 0, latched: false, cause: 'none' };
  manager.currentPipeline = 'B';
  manager.applyNativeRuntimeEvents([recovery], [plugin]);
  assert.equal(plugin.predictionFault, true, 'late A response cannot update inactive A');
  manager.currentPipeline = 'A';
  const replacement = new context.AdaptivePredictionEffectPlugin();
  Object.assign(replacement, plugin, { predictionFault: true });
  manager.pipelineA = [replacement];
  manager.applyNativeRuntimeEvents([recovery], [plugin]);
  assert.equal(events.length, 1, 'captured object identity rejects a replacement with the same ID');
  manager.applyNativeRuntimeEvents([recovery], [replacement]);
  assert.equal(replacement.predictionFault, false);
  assert.equal(replacement._statusElement.hidden, true);
  manager.applyNativeRuntimeEvents([{ ...fault, generation: 99 }], [replacement]);
  assert.equal(replacement.predictionFault, false, 'a prior native instance epoch cannot relatch the effect');
  port.close();
});

test('startup rebuilds a pending state replacement but preserves an ordinary ready DSP',
  async () => {
    const initStart = source.indexOf('  async initAudio()');
    const initEnd = source.indexOf('\n  async initializeAudioWorklet()', initStart);
    assert.notEqual(initStart, -1, 'AudioManager.initAudio is missing');
    assert.notEqual(initEnd, -1, 'AudioManager.initAudio boundary is missing');

    const runStartup = async stateReplacementPending => {
      const calls = [];
      const appliedExecutionStates = [];
      const preparedPipelines = [];
      const nowPlaying = { title: 'Host track', album: '', artist: '', artwork: [] };
      const hostTransport = { available: true, projectTimeSamples: 144000, sampleRate: 48000, playing: false };
      const executionStates = [{
        pluginId: 17,
        pluginType: 'AMRadioSimulatorPlugin',
        state: 'active'
      }];
      const lyrics = { text: 'Host line', format: 'text', timeOffset: 0, duration: 0 };
      const context = {
        performance,
        getPluginParameterOptions: () => ({}),
        noop() {},
        fakeAudioContext: (sampleRate, channels) => ({ sampleRate, channels }),
        fakeNode: port => ({ port }),
        window: {
          app: { initialized: false },
          __effetuneHostCall: async (type, payload) => {
            calls.push({ type, payload });
            return {
              ok: true,
              dspReady: true,
              stateReplacementPending,
              engineSampleRate: 48000,
              channels: 2,
              contextGeneration: 7,
              masterBypass: false,
              nowPlayingRevision: 5,
              nowPlaying,
              lyricsRevision: 3,
              lyrics,
              hostTransport,
              executionStates
            };
          }
        }
      };
      vm.runInNewContext(
        `this.Manager = class {${source.slice(initStart, initEnd)}\n` +
          `${source.slice(rebuildStart, rebuildEnd)}\n${nowPlayingMethods}\n};`, context);
      const plugin = {
        id: 17,
        name: 'Offset',
        enabled: true,
        getParameters: () => ({ of: -0.5 }),
        getWorkletPluginData(parameters) {
          return { id: this.id, type: 'DCOffsetPlugin', enabled: true, parameters };
        }
      };
      const manager = new context.Manager();
      Object.assign(manager, {
        contextManager: {},
        ioManager: {},
        nativeNode: {},
        nowPlayingRevision: 0,
        nowPlayingMetadata: null,
        currentPipeline: 'A',
        pipelineA: [plugin],
        getCurrentPipeline() { return this.pipelineA; },
        pipelineProcessor: {
          setPipeline(pipeline) { preparedPipelines.push([...pipeline]); },
          setMasterBypass() {}
        },
        nativePort: {
          postMessage(message) { calls.push({ type: message.type, payload: message }); }
        },
        applyNativePerformanceStatus() {},
        isDspReady: () => true,
        applyNativeBypass() {},
        applyNativeExecutionStates(states) { appliedExecutionStates.push(states); },
        applyHostAutomationDeltas() {},
        applyHostDiagnostics() {},
        updateExposedProperties() {},
        seedRestoredAutomationBaseline() {},
        synchronizeNativeAssetMembership() {},
        dispatchEvent() {}
      });

      assert.equal(await manager.initAudio(), '');
      assert.equal(manager.getNowPlayingMetadata(), nowPlaying);
      assert.deepEqual({ ...manager.getHostTransport() }, hostTransport,
        'every fresh editor receives the retained project transport in its startup handshake');
      assert.equal(manager.nowPlayingRevision, 5, 'each fresh editor receives the retained host track at startup');
      assert.equal(manager.lyricsSnapshot, lyrics, 'each fresh editor receives the retained host lyrics at startup');
      assert.equal(manager.lyricsRevision, 3);
      assert.equal(await manager.rebuildPipeline(), '');
      return { calls, appliedExecutionStates, executionStates, preparedPipelines };
    };

    const pendingStartup = await runStartup(true);
    const pendingCalls = pendingStartup.calls;
    assert.deepEqual(pendingCalls.map(call => call.type),
      ['host/getInfo', 'updatePlugins'],
      'a ready retained DSP with pending restored state receives one startup rebuild');
    assert.deepEqual({ ...pendingCalls[0].payload },
      { startup: true, nowPlayingRevision: 0, lyricsRevision: 0 },
      'the pending decision comes from the page startup handshake');

    assert.deepEqual(pendingStartup.appliedExecutionStates, [],
      'a replacement rebuild waits for the new native image to report its own states');
    assert.deepEqual(pendingStartup.preparedPipelines.map(pipeline => pipeline.map(p => p.id)),
      [[17]], 'the validator prepares the replacement logical pipeline before native rebuild');

    const ordinaryStartup = await runStartup(false);
    const ordinaryCalls = ordinaryStartup.calls;
    assert.deepEqual(ordinaryCalls.map(call => call.type), ['host/getInfo'],
      'an ordinary ready editor recreation preserves native DSP without rebuilding');
    assert.deepEqual(ordinaryStartup.appliedExecutionStates,
      [ordinaryStartup.executionStates],
      'the preserved native image republishes its execution states after JS restoration');
    assert.deepEqual(ordinaryStartup.preparedPipelines.map(pipeline => pipeline.map(p => p.id)),
      [[17]], 'preserved startup prepares the restored logical image before state validation');
  });

test('initial native rebuild settles authoritative readiness before publishing graph success', async () => {
  const browserSource = await readFile(path.join(projectRoot, 'external', 'effetune', 'js', 'audio-manager.js'), 'utf8');
  const method = name => browserSource.match(new RegExp(`    ${name}\\(\\) \\{[\\s\\S]*?\\n    \\}`))[0];
  const initStart = source.indexOf('  async initAudio()');
  const initEnd = source.indexOf('\n  async initializeAudioWorklet()', initStart);
  const statusStart = source.indexOf('  applyNativePerformanceStatus(');
  const statusEnd = source.indexOf('\n  applyNativeRuntimeEvents(', statusStart);
  const syncStart = source.indexOf('  async synchronizeNativeContext(');
  const syncEnd = source.indexOf('\n  scheduleLatencyService()', syncStart);
  for (const scenario of ['ready', 'unavailable', 'rebuild-failed', 'refresh-failed',
    'preserved', 'other-generation', 'other-generation-unready', 'runtime', 'context-sync']) {
    const generationChanged = scenario.startsWith('other-generation');
    const pendingRestore = scenario === 'other-generation-unready';
    const initiallyReady = scenario === 'preserved' || pendingRestore;
    const { context, port, node } = createNativePort();
    const calls = [], events = [];
    const snapshot = Promise.withResolvers();
    context.console = { ...console, error() {} };
    Object.assign(context, { noop() {}, fakeNode: port => ({ port }),
      fakeAudioContext: (sampleRate, channels) => ({ sampleRate,
        destination: { channelCount: channels, maxChannelCount: channels } }) });
    vm.runInNewContext(`this.Manager = class { ${source.slice(initStart, initEnd)}
      ${source.slice(statusStart, statusEnd)} ${readinessMethod}
      ${source.slice(rebuildStart, rebuildEnd)} ${nowPlayingMethods}
      ${source.slice(syncStart, syncEnd)}
      ${method('_getPrimaryWorkletNode')} ${method('isDspReady')} };`, context);
    const pipelineA = [{ id: 17 }], pipelineB = [{ id: 42, name: 'DC Offset', enabled: true,
      getParameters: () => ({ of: .25 }),
      getWorkletPluginData(parameters) { return { id: this.id, type: 'DCOffsetPlugin', enabled: true, parameters }; } }];
    const manager = Object.assign(new context.Manager(), {
      contextManager: {}, ioManager: {}, nativePort: port, nativeNode: node,
      _dspCapabilitiesByNode: new Map(), pipelineA, pipelineB, currentPipeline: 'B',
      getCurrentPipeline() { return this.pipelineB; },
      getTotalPipelineLatencySamples: () => 0,
      applyNativeBypass() {}, applyHostAutomationDeltas() {}, applyHostDiagnostics() {},
      applyNativeExecutionStates() {}, updateExposedProperties() { this.audioContext = this.contextManager.audioContext; },
      seedRestoredAutomationBaseline() {}, synchronizeNativeAssetMembership() {}, scheduleLatencyService() {},
      dispatchEvent: type => events.push(type)
    });
    port.owner = manager;
    context.window.__effetuneHostCall = async (type, payload) => {
      calls.push(type);
      if (type === 'pipeline/rebuild') {
        if (scenario === 'rebuild-failed') throw new Error('Test rebuild rejected');
        if (pendingRestore) {
          const first = calls.filter(call => call === 'pipeline/rebuild').length === 1;
          assert.equal(payload.packingFormat.sampleRate, first ? 48000 : 96000);
          return { ok: true, dspReady: !first };
        }
        return { ok: true };
      }
      assert.equal(type, 'host/getInfo');
      if (pendingRestore && calls.filter(call => call === 'pipeline/rebuild').length === 2) {
        return { dspReady: true, contextGeneration: 8, engineSampleRate: 96000, channels: 2 };
      }
      if (!payload?.startup) return snapshot.promise;
      return { dspReady: initiallyReady, stateReplacementPending: pendingRestore,
        contextGeneration: 7, engineSampleRate: 48000, channels: 2 };
    };
    assert.equal(await manager.initAudio(), '');
    assert.equal(manager.isDspReady(), initiallyReady);
    if (scenario === 'runtime') context.window.app.initialized = true;
    if (scenario === 'context-sync') manager.nativeContextSync = Promise.resolve();
    const rebuilt = manager.rebuildPipeline();
    if (generationChanged || ['ready', 'unavailable', 'refresh-failed'].includes(scenario)) {
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.deepEqual(calls, ['host/getInfo', 'pipeline/rebuild', 'host/getInfo']);
      assert.equal(events.includes('audioGraphRebuilt'), false, 'startup awaits its authoritative snapshot');
      assert.equal(manager.isDspReady(), initiallyReady);
    }
    if (scenario === 'refresh-failed') snapshot.reject(new Error('Test snapshot rejected'));
    else snapshot.resolve({ dspReady: scenario !== 'unavailable' && !pendingRestore,
      contextGeneration: generationChanged ? 8 : 7, engineSampleRate: pendingRestore ? 96000 : 48000, channels: 2 });
    assert.equal(await rebuilt, scenario === 'rebuild-failed' ? 'Audio Error: Test rebuild rejected'
      : scenario === 'refresh-failed' ? 'Audio Error: Test snapshot rejected' : '');
    assert.equal(manager.isDspReady(), generationChanged || ['ready', 'preserved'].includes(scenario));
    assert.equal(events.includes('audioGraphRebuilt'), !scenario.endsWith('-failed'));
    if (scenario === 'preserved') assert.deepEqual(calls, ['host/getInfo']);
    if (['runtime', 'context-sync', 'rebuild-failed'].includes(scenario))
      assert.deepEqual(calls, ['host/getInfo', 'pipeline/rebuild']);
    assert.equal(manager.currentPipeline, 'B');
    assert.equal(manager.pipelineA, pipelineA);
    assert.equal(manager.pipelineB, pipelineB);
    if (generationChanged) {
      const expected = ['host/getInfo', 'pipeline/rebuild', 'host/getInfo', 'pipeline/rebuild'];
      if (pendingRestore) expected.push('host/getInfo');
      assert.deepEqual(calls, expected);
    }
    assert.equal(manager.nativeContextGeneration, generationChanged ? 8 : 7);
    port.close();
  }
});

test('audio graph rebuild waits for native success and propagates native failure', async () => {
  const { context, port } = createNativePort();
  vm.runInNewContext(
    `this.rebuildPipeline = ({${source.slice(rebuildStart, rebuildEnd)}}).rebuildPipeline;`,
    context
  );
  context.window.app.initialized = true;
  const events = [];
  const plugin = {
    id: 17,
    name: 'Offset',
    enabled: true,
    getParameters: () => ({ of: 0.25 }),
    getWorkletPluginData(parameters) {
      return { id: this.id, type: 'DCOffsetPlugin', enabled: true, parameters };
    }
  };
  const manager = {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    audioContext: { sampleRate: 48000, destination: { channelCount: 2 } },
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    dispatchEvent(type) { events.push(type); },
    applyHostAutomationDeltas() {},
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  };
  port.owner = manager;

  let resolveRebuild;
  context.window.__effetuneHostCall = () => new Promise(resolve => {
    resolveRebuild = resolve;
  });
  const pending = context.rebuildPipeline.call(manager);
  await new Promise(resolve => queueMicrotask(resolve));
  assert.deepEqual(events, [], 'the graph event is not published while native rebuild is pending');
  resolveRebuild({ ok: true });
  assert.equal(await pending, '');
  assert.deepEqual(events, ['audioGraphRebuilt'],
    'the graph event is published only after native rebuild succeeds');

  context.console = { ...console, error() {} };
  context.window.__effetuneHostCall = async () => {
    throw new Error('native rebuild rejected');
  };
  assert.equal(await context.rebuildPipeline.call(manager),
    'Audio Error: native rebuild rejected');
  assert.deepEqual(events, ['audioGraphRebuilt'],
    'a failed native rebuild returns an error without publishing a success event');

  await assert.doesNotReject(() => port.postMessage({
    type: 'updatePlugins', plugins: [plugin]
  }));
});

test('refused normal topology mutations restore the native authority', async () => {
  const { context, port } = createNativePort();
  vm.runInNewContext(
    `this.commitPowerTopologyMutation = ({${source.slice(
      topologyCommitStart, topologyCommitEnd)}}).commitPowerTopologyMutation;`,
    context
  );
  const errors = [];
  let reloads = 0;
  context.window.uiManager = { setError(message) { errors.push(message); } };
  context.window.location = { reload() { reloads++; } };
  context.window.__effetuneHostCall = async () => {
    throw new Error('native topology rejected');
  };
  const manager = { nativePort: port };

  const committed = await context.commitPowerTopologyMutation.call(
    manager,
    { type: 'updatePlugins', plugins: [] },
    { reason: 'pipeline-full-update' }
  );
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(committed, false, 'the refused mutation is not reported as committed');
  assert.equal(reloads, 1, 'the editor reloads the unchanged native authority once');
  assert.deepEqual(errors,
    ['The pipeline change could not be applied. The previous pipeline was restored.']);

  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'Offset',
    enabled: true,
    parameters: { of: 0.25 }
  };
  port.owner.pipelineA = [plugin];
  const updated = await context.commitPowerTopologyMutation.call(
    manager,
    { type: 'updatePlugin', plugin },
    { reason: 'pipeline-plugin-update' }
  );
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(updated, false, 'a refused single plug-in mutation is not reported as committed');
  assert.equal(reloads, 1, 'the one-shot rollback does not schedule a reload loop');

  vm.runInNewContext(
    `this.setMasterBypass = ({${source.slice(
      masterBypassStart, masterBypassEnd)}}).setMasterBypass;`,
    context
  );
  const bypassManager = {
    nativePort: port,
    masterBypass: false,
    applyNativeBypass(value) { this.masterBypass = value; },
    commitPowerTopologyMutation: context.commitPowerTopologyMutation
  };
  await context.setMasterBypass.call(bypassManager, true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(reloads, 2, 'a refused direct bypass edit restores native authority');
});

async function createRestoredEditorFixture() {
  const fixture = createNativePort();
  const { context, port } = fixture;
  const methodStart = source.indexOf('  seedRestoredAutomationBaseline()');
  const methodEnd = source.indexOf('\n  async synchronizeNativeContext(', methodStart);
  assert.notEqual(methodStart, -1, 'restored automation baseline seed is missing');
  assert.notEqual(methodEnd, -1, 'restored automation method boundary is missing');
  vm.runInNewContext(`this.RestoredManager = class {${source.slice(methodStart, methodEnd)}\n};` +
    `this.rebuildPipeline = ({${source.slice(rebuildStart, rebuildEnd)}}).rebuildPipeline;`,
  context);

  const manager = new context.RestoredManager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [],
    pipelineB: null,
    nativePort: port,
    hostAutomationApplyDepth: 0,
    preserveReadyNativePipelineDuringStartup: true,
    getCurrentPipeline() { return this.currentPipeline === 'B' ? this.pipelineB : this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;

  const nativeSnapshot = {
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: 'of', elementIndex: 0, normalized: 0.625
  };
  manager.applyHostAutomationDelta(nativeSnapshot);
  assert.equal(port.deferredHostAutomationDeltas.size, 1,
    'a snapshot arriving before restored plug-in construction remains queued');

  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: true,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(parameters) { this.parameters = parameters; },
    setEnabled(enabled) { this.enabled = enabled; }
  };
  manager.pipelineA = [plugin];
  await context.rebuildPipeline.call(manager);
  assert.equal(port.deferredHostAutomationDeltas.size, 0,
    'the restored baseline replays the early native snapshot');
  assert.equal(plugin.parameters.of, 0.25,
    'the replayed native snapshot wins over the serialized editor value');
  return { ...fixture, manager, plugin, nativeSnapshot };
}

test('reopened editor first bound edit uses the native snapshot without manual seeding', async () => {
  const { hostCalls, manager, plugin, port } = await createRestoredEditorFixture();
  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  const [sent] = automationEditPayloads(hostCalls);
  assert.ok(sent, 'the first restored-editor edit is emitted as host automation');
  assert.equal(sent.normalized, 0.75);
  manager.applyHostAutomationDelta({ ...sent, normalized: 0.875 });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(plugin.parameters.of, 0.75,
    'a differing host delta replaces the optimistic first edit');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.875);
});

// A host with no Write lane armed answers the edit transaction with a refusal.
// That is the host declining to record the automation, not declining the edit,
// so the knob, the plug-in model and the baseline all stay where the user put
// them and nothing is sent a second time.
test('reopened editor first bound edit survives a host that will not record it', async () => {
  const { context, hostCalls, plugin, port } = await createRestoredEditorFixture();
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    return { ok: true };
  };
  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
    'the refusal is not answered with a second request of any kind');
  assert.equal(plugin.parameters.of, 0.5,
    'the knob stays where the user left it');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75,
    'and the baseline holds the value the plug-in adopted');
});

// The removed grace timer republished the previous value once a round trip
// outlasted 250 ms, and a republished value reaches performEdit -- so a
// Write-armed lane recorded a reverse-motion point the user never performed
// purely because the native side was busy. A plug-in update that rebuilds the
// whole native pipeline inside the request routinely takes that long.
test('a bridge slower than the old grace interval writes no reverse-motion edit', async () => {
  const fixture = await createRestoredEditorFixture();
  const { hostCalls, plugin, port } = fixture;
  silenceAutomationEdits(fixture);
  plugin.parameters.of = 0.5;
  // The request itself never settles, so nothing but a timer could end this.
  void port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 400));

  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.normalized), [0.75],
    'the one value the user asked for is the only edit that ever travels');
  assert.equal(hostCalls.filter(call => call.type === 'pipeline/updatePlugin').length, 1,
    'and no image is republished behind it');
  assert.equal(plugin.parameters.of, 0.5, 'the knob is not moved under the user');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75);
});

test('bound UI edits are gestures and do not precommit the native plugin update', async () => {
  const { context, hostCalls, port } = createNativePort();
  const [descriptor] = context.DSP_AUTOMATION_CATALOG.DCOffsetPlugin;
  assert.equal(descriptor.key, 'of');
  assert.equal(descriptor.publicName, 'offset');
  context.window.app.initialized = true;
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.pipelineB = [];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = delta => hostCalls.push({ type: 'reconcile', delta });
  port.rememberAdoptedPlugin('A', plugin);

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
    'the image and the gesture it carries cost one request between them');
  assert.equal(hostCalls[0].payload.plugin.parameters.of, 0.5,
    'the ordinary full image remains a non-authoritative UI payload');
  const [edit] = automationEditPayloads(hostCalls);
  assert.equal(edit.normalized, 0.75,
    'the generated conversion drives the VST gesture value');
  assert.equal(edit.parameterKey, descriptor.key,
    'the generated key crosses the WebView-to-native message boundary');
  assert.notEqual(edit.parameterKey, descriptor.publicName,
    'the display-only public name is not serialized as identity');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75,
    'the gesture -- not the full image -- advances the host-adopted authority');
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
    'and nothing is sent behind it');
});

// The upstream controls report values only -- 'input' on a slider, 'change' on a
// select -- so the touch boundary a host records automation inside has to be
// derived from the pointer instead. A drag is one touch however many values it
// emits, and an edit made with no pointer down is a complete touch of its own.
test('a pointer drag derives one touch boundary per target instead of one per value',
  async () => {
    const { context, hostCalls, port } = createNativePort();
    const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
    port.owner.pipelineA = [plugin];
    port.owner.pipelineB = [];
    port.owner.hostAutomationApplyDepth = 0;
    port.owner.applyHostAutomationDelta = delta => hostCalls.push({ type: 'reconcile', delta });
    port.rememberAdoptedPlugin('A', plugin);

    context.window.dispatch('pointerdown');
    // Every value differs from the baseline the drag started on: change
    // detection compares against the adopted value, which the answers only
    // advance once the frame below publishes them.
    for (const value of [-0.5, 0.25, 0.5]) {
      plugin.parameters.of = value;
      void port.postMessage({ type: 'updatePlugin', plugin });
    }
    await new Promise(resolve => setTimeout(resolve, 0));

    const dragged = automationEditPayloads(hostCalls);
    assert.deepEqual(dragged.map(edit => edit.normalized), [0.25, 0.625, 0.75],
      'every value of the drag reaches the native side');
    // Every value asks for the touch, and the native open is idempotent, so the
    // drag is still the one beginEdit a host keys its automation writer on --
    // pinned natively by testRepeatedBeginKeepsOneTouchAndReopensAfterANativeClose.
    // Asking only once left a drag whose touch the native side had closed on its
    // own -- a suspend, a state restore, an editor detach -- with no touch window
    // for the rest of its values, and nothing on either side able to notice.
    assert.deepEqual(dragged.map(edit => edit.beginGesture), [true, true, true],
      'every value of the drag asks for the touch, so a lost one is recoverable');
    assert.deepEqual(dragged.map(edit => edit.endGesture), [false, false, false],
      'no value inside the drag ends the touch');
    assert.equal(hostCalls.filter(call => call.type === 'automation/endGesture').length, 0,
      'the touch stays open while the pointer is down');

    context.window.dispatch('pointerup');
    await new Promise(resolve => setTimeout(resolve, 0));

    const closes = hostCalls.filter(call => call.type === 'automation/endGesture');
    assert.equal(closes.length, 1, 'releasing the pointer closes the touch exactly once');
    assert.deepEqual(Array.from(closes[0].payload.targets, target => ({ ...target })), [{
      pipeline: 'A',
      pluginId: 17,
      pluginType: 'DCOffsetPlugin',
      parameterKey: 'of',
      elementIndex: 0
    }], 'the close names the target the drag moved, and no value');

    // No pointer is down, so this is a keyboard arrow or a typed value: one
    // complete touch of its own, which is what it has always been.
    plugin.parameters.of = 1;
    void port.postMessage({ type: 'updatePlugin', plugin });
    await new Promise(resolve => setTimeout(resolve, 0));
    const [discrete] = automationEditPayloads(hostCalls).slice(-1);
    assert.equal(discrete.normalized, 1);
    assert.equal(discrete.beginGesture, true,
      'an edit made with no pointer down opens its own touch');
    assert.equal(discrete.endGesture, true,
      'an edit made with no pointer down ends its own touch');
  });

// An effect power button changes the plug-in from its click handler. DOM click
// is dispatched after pointerup, so a gesture layer that closes synchronously
// on pointerup turns every button press into a zero-duration edit: beginEdit,
// performEdit and endEdit all reach the host together after the hand is already
// reported as gone. Sliders do not expose the defect because their input events
// arrive while the pointer is still down.
test('an effect toggle keeps its host touch open from pointerdown through click', async () => {
  const { context, hostCalls, port } = createNativePort();
  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    enabled: true,
    parameters: { of: 0 }
  };
  port.owner.pipelineA = [plugin];
  port.owner.pipelineB = [];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = () => {};
  port.rememberAdoptedPlugin('A', plugin);

  const item = { dataset: { pluginId: '17' } };
  const toggle = {
    classList: { contains: name => name === 'toggle-button' },
    closest: selector => selector === '.toggle-button' ? toggle :
      (selector === '.pipeline-item' ? item : null)
  };

  context.window.dispatch('pointerdown', {
    target: toggle, pointerId: 1, isPrimary: true, buttons: 1
  });
  assert.deepEqual(hostCalls.map(call => call.type), ['automation/beginGesture'],
    'pointerdown opens the already-bound node-enable touch before activation');

  // This is the browser ordering used by the upstream onclick handler: the
  // release event completes first, then click changes enabled and publishes the
  // plug-in image before the next task runs.
  context.window.dispatch('pointerup', {
    target: toggle, pointerId: 1, isPrimary: true, buttons: 0
  });
  plugin.enabled = false;
  void port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(hostCalls.map(call => call.type), [
    'automation/beginGesture',
    'pipeline/updatePlugin',
    'automation/endGesture'
  ], 'the value travels inside the touch and the release follows it');
  const [edit] = automationEditPayloads(hostCalls);
  assert.equal(edit.parameterKey, '__enabled');
  assert.equal(edit.normalized, 0);
  assert.equal(edit.beginGesture, true);
  assert.equal(edit.endGesture, false,
    'the click value does not close the touch in its own transaction');
});

// A release the WebView never sees is the case that leaves the host believing
// the user's hand is still on the control, so every other way a pointer can
// stop being down has to close the touch as well.
test('a cancelled pointer and a lost window focus each close an open touch', async () => {
  for (const closingEvent of ['pointercancel', 'lostpointercapture', 'blur']) {
    const { context, hostCalls, port } = createNativePort();
    const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
    port.owner.pipelineA = [plugin];
    port.owner.pipelineB = [];
    port.owner.hostAutomationApplyDepth = 0;
    port.owner.applyHostAutomationDelta = () => {};
    port.rememberAdoptedPlugin('A', plugin);

    context.window.dispatch('pointerdown');
    plugin.parameters.of = 0.5;
    void port.postMessage({ type: 'updatePlugin', plugin });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(automationEditPayloads(hostCalls)[0].endGesture, false,
      `the touch is open before ${closingEvent}`);

    context.window.dispatch(closingEvent);
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.equal(hostCalls.filter(call => call.type === 'automation/endGesture').length, 1,
      `${closingEvent} closes the open touch`);
    assert.equal(port.pointerGestureOpen, false,
      `${closingEvent} leaves no gesture open`);
  }
});

// One plug-in and one drag, ready to have a touch opened on it.
function createTouchFixture() {
  const fixture = createNativePort();
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  fixture.port.owner.pipelineA = [plugin];
  fixture.port.owner.pipelineB = [];
  fixture.port.owner.hostAutomationApplyDepth = 0;
  fixture.port.owner.applyHostAutomationDelta = () => {};
  fixture.port.rememberAdoptedPlugin('A', plugin);
  const drag = async value => {
    plugin.parameters.of = value;
    void fixture.port.postMessage({ type: 'updatePlugin', plugin });
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  const closes = () =>
    fixture.hostCalls.filter(call => call.type === 'automation/endGesture');
  return { ...fixture, plugin, drag, closes };
}

// Upstream renders every parameter as a focusable <input type="range"> beside an
// <input type="number">, so pressing on one control while another holds focus
// dispatches a blur on that other control. 'blur' does not bubble, but it does
// traverse the capture phase, so a capturing window listener sees every one of
// them: the press that had just opened the touch closed it again, and the rest
// of that drag was emitted as one-shot edits -- both original symptoms, on every
// drag after the first interaction.
test('a blur inside the editor leaves an open touch alone and a window blur ends it',
  async () => {
    const { context, drag, closes, hostCalls, port } = createTouchFixture();

    context.window.dispatch('pointerdown');
    await drag(0.5);

    // The control the press took the focus away from: a descendant of the
    // window, and an event that neither bubbles nor targets the window.
    context.window.dispatch('blur', { target: { tagName: 'INPUT', type: 'range' } });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(closes().length, 0,
      'a blur on a control inside the editor does not end the touch');
    assert.equal(port.pointerGestureOpen, true,
      'the touch the press opened is still open');

    await drag(0.75);
    assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.endGesture),
      [false, false],
      'every value of the drag is still emitted inside the one touch');

    context.window.dispatch('blur');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(closes().length, 1,
      'a blur on the window itself ends the touch the pointer events never closed');
    assert.equal(port.pointerGestureOpen, false, 'and leaves no gesture open');

    // The behaviour above is what the registration below is for, and the phase
    // is the whole of it: every other listener the gesture uses is capturing.
    const registrations = context.window.listenersFor('blur');
    assert.equal(registrations.length, 1, 'the window carries one blur listener');
    assert.equal(registrations[0].capture, false,
      'the blur listener does not ask for the capture phase, so only a blur ' +
      'targeted at the window itself can reach it');
    assert.deepEqual(['pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture']
      .map(type => context.window.listenersFor(type).every(entry => entry.capture)),
    [true, true, true, true],
    'every pointer listener is capturing, so no control can hide the boundary');
  });

// A pointer gesture is not one boolean. A second finger lifting reports a
// pointerup of its own while the user is still holding the control with the
// first -- and closing the touch there degrades the rest of that drag into
// one-shot edits. A second contact is not a fresh interaction either: the
// platform marks it isPrimary false, which is exactly what distinguishes it
// from the press that starts one.
test('a touch survives a second pointer and ends when the last one lifts', async () => {
  const { context, drag, closes, hostCalls, port } = createTouchFixture();

  context.window.dispatch('pointerdown', { pointerId: 1, isPrimary: true, buttons: 1 });
  await drag(0.5);
  context.window.dispatch('pointerdown', { pointerId: 2, isPrimary: false, buttons: 1 });
  context.window.dispatch('pointerup', { pointerId: 2, isPrimary: false, buttons: 0 });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(closes().length, 0,
    'lifting the second pointer does not end the touch the first still holds');
  assert.equal(port.pointerGestureOpen, true, 'the touch is still open');

  await drag(0.75);
  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.endGesture),
    [false, false],
    'the values after the second pointer still ride inside the same touch');

  context.window.dispatch('pointerup', { pointerId: 1, isPrimary: true, buttons: 0 });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(closes().length, 1, 'the last pointer lifting ends the touch');
  assert.equal(port.pointerGestureOpen, false, 'and leaves no gesture open');
});

// A mouse reports every one of its buttons under one pointer id, so the id
// alone cannot say whether the hand let go: pressing the right button mid-drag
// and releasing it raises a pointerdown and a pointerup that name the very
// pointer still holding the control. What separates them is buttons, which
// names what remains down after the release.
test('a touch survives a second mouse button pressed and released inside it', async () => {
  const { context, drag, closes, hostCalls, port } = createTouchFixture();

  context.window.dispatch('pointerdown',
    { pointerId: 1, isPrimary: true, button: 0, buttons: 1 });
  await drag(0.5);
  context.window.dispatch('pointerdown',
    { pointerId: 1, isPrimary: true, button: 2, buttons: 3 });
  context.window.dispatch('pointerup',
    { pointerId: 1, isPrimary: true, button: 2, buttons: 1 });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(closes().length, 0,
    'releasing the second button does not end the touch the first one holds');
  assert.equal(port.pointerGestureOpen, true, 'the touch is still open');

  await drag(0.75);
  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.endGesture),
    [false, false],
    'the values after the second button still ride inside the same touch');

  context.window.dispatch('pointerup',
    { pointerId: 1, isPrimary: true, button: 0, buttons: 0 });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(closes().length, 1, 'letting go of the last button ends the touch');
  assert.equal(port.pointerGestureOpen, false, 'and leaves no gesture open');
});

// The release the page never hears. Chromium opens a <select> popup on the
// press and takes capture, so the page sees the pointerdown and nothing else:
// no pointerup, no pointercancel, no lostpointercapture, and the focus never
// leaves the page, so no window blur either. Upstream renders filter types,
// crossover slopes and oversampling factors as <select>, and a native context
// menu on right-click loses the release the same way, so this is an ordinary
// interaction rather than an exotic one.
//
// A record of which pointers are down that only a matching release can empty
// never empties again after one of these: "no pointer is down" is unreachable,
// every later edit is stamped as sitting inside a touch, and the close that
// would end it is never reached. The host keeps a write lane open on every
// control the user touches afterwards, and the block keeps ignoring the
// automation the host plays back into each of them for the rest of the session.
test('a press whose release never arrives does not poison every later touch',
  async () => {
    const { context, drag, closes, hostCalls, port } = createTouchFixture();

    // A touchscreen press on a <select>: every contact is a pointer of its own,
    // and this one is released into the popup the page cannot see.
    context.window.dispatch('pointerdown', { pointerId: 2, isPrimary: true, buttons: 1 });

    // The control the user drags next, a whole interaction later.
    context.window.dispatch('pointerdown', { pointerId: 3, isPrimary: true, buttons: 1 });
    await drag(0.5);
    assert.equal(port.pointerGestureOpen, true, 'the later drag still opens a touch');
    assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.endGesture), [false],
      'and its values still ride inside that touch');
    assert.equal(closes().length, 0, 'which is not ended while the pointer is down');

    context.window.dispatch('pointerup', { pointerId: 3, isPrimary: true, buttons: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.equal(closes().length, 1,
      'releasing the later drag still ends the touch it opened');
    assert.equal(port.pointerGestureOpen, false, 'and leaves no gesture open');
    assert.equal(port.livePointerIds.size, 0,
      'and leaves no pointer behind that a later release would have to account for');

    // The same class with a mouse, whose buttons all share one pointer id: a
    // right-click opens a native context menu that swallows the release.
    context.window.dispatch('pointerdown',
      { pointerId: 1, isPrimary: true, button: 2, buttons: 2 });
    context.window.dispatch('pointerdown',
      { pointerId: 1, isPrimary: true, button: 0, buttons: 1 });
    await drag(0.25);
    assert.equal(port.pointerGestureOpen, true,
      'the drag after the lost right-click release opens its own touch');

    context.window.dispatch('pointerup',
      { pointerId: 1, isPrimary: true, button: 0, buttons: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(closes().length, 2, 'and releasing it ends that touch too');
    assert.equal(port.pointerGestureOpen, false, 'leaving no gesture open');
  });

// Closing the port releases the pointer listeners, so a touch still open here
// can never be closed by anything afterwards: the host would keep believing the
// user's hand is on the control, and the block would keep ignoring the
// automation the host plays back into it for the rest of the session.
test('closing the port ends a touch nothing else could release', async () => {
  const { context, drag, closes, port } = createTouchFixture();

  context.window.dispatch('pointerdown');
  await drag(0.5);
  port.close();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(closes().length, 1, 'closing the port ends the open touch');
  assert.deepEqual(Array.from(closes()[0].payload.targets, target => ({ ...target })), [{
    pipeline: 'A',
    pluginId: 17,
    pluginType: 'DCOffsetPlugin',
    parameterKey: 'of',
    elementIndex: 0
  }], 'the close names the target the drag moved');
  assert.equal(port.pointerGestureOpen, false, 'and leaves no gesture open');
  for (const type of ['pointerdown', 'pointerup', 'pointercancel',
    'lostpointercapture', 'blur']) {
    assert.equal(context.window.hasListener(type), false,
      `a closed port leaves no ${type} listener behind`);
  }
});

test('a host delta that repeats the value a gesture sent changes nothing', async () => {
  const { hostCalls, port } = createNativePort();
  const reconciled = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
  port.rememberAdoptedPlugin('A', plugin);

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));
  const [delta] = automationEditPayloads(hostCalls);
  port.owner.applyHostAutomationDelta(delta);

  assert.deepEqual(reconciled.map(item => item.normalized), [0.75],
    'an echo of the gesture is applied once and asks for the same value');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75);
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
    'and nothing travels back out for it');
});

test('a differing host delta replaces the value the gesture adopted', async () => {
  const { hostCalls, port } = createNativePort();
  const reconciled = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
  port.rememberAdoptedPlugin('A', plugin);

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));
  const [sent] = automationEditPayloads(hostCalls);
  port.owner.applyHostAutomationDelta({ ...sent, normalized: 0.625 });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(reconciled.map(item => item.normalized), [0.625],
    'host automation takes the lane back once the touch is over');
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
    'and the value it brought never travels back out as a gesture');
});

// Silence used to arm a rollback. The value is the plug-in's own from the moment
// it is sent, so an answer that never comes has nothing to undo.
test('an unanswered bridge gesture is left exactly as the user made it', async () => {
  const fixture = createNativePort();
  const { hostCalls, port } = fixture;
  const reconciled = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
  port.rememberAdoptedPlugin('A', plugin);
  silenceAutomationEdits(fixture);

  plugin.parameters.of = 0.5;
  // The request itself never settles, so nothing but a timer could end this.
  void port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.deepEqual(reconciled, [], 'nothing is put back');
  assert.equal(plugin.parameters.of, 0.5);
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75);
  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.normalized), [0.75],
    'and the one value the user asked for is the only edit that travelled');
});

test('an unbound gesture keeps the sent value instead of rolling back', async () => {
  const { context, hostCalls, port } = createNativePort();
  const reconciled = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
  port.rememberAdoptedPlugin('A', plugin);
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    return { ok: true };
  };

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 15));

  assert.deepEqual(reconciled, [],
    'a refused allocation never rolls the value the user set back');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75,
    'the sent value becomes the adopted baseline when no lane was assigned');
});

test('a bound gesture keeps the accepted value without waiting for a host delta', async () => {
  const { context, hostCalls, plugin, port } = createEchoingPluginFixture();
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    // A host that records the edit is free never to echo it back to the editor.
    return { ok: true };
  };

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(plugin.parameters.of, 0.5,
    'the knob stays where the gesture left it instead of rolling back');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75,
    'the value the user set becomes the adopted baseline');
  assert.equal(hostCalls.filter(call => call.type === 'pipeline/updatePlugin').length, 1,
    'no correction is republished over the value the host already took');
});

test('a plug-in enable toggle emits the synthetic node-enable gesture', async () => {
  const { hostCalls, port } = createNativePort();
  const plugin = { id: 17, type: 'DCOffsetPlugin', enabled: true, parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.pipelineB = [];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = () => {};

  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(automationEditPayloads(hostCalls).length, 0,
    'the first update only seeds the enable baseline');

  plugin.enabled = false;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  const edits = automationEditPayloads(hostCalls);
  assert.equal(edits.length, 1, 'only the changed enable state becomes a gesture');
  assert.equal(edits[0].parameterKey, '__enabled');
  assert.equal(edits[0].elementIndex, 0);
  assert.equal(edits[0].normalized, 0);
});

test('a host node-enable delta toggles the plug-in and adopts its value', async () => {
  const { context, hostCalls, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: true,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(next) { this.parameters = { ...next }; },
    setEnabled(enabled) { this.enabled = enabled; }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;

  assert.equal(manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: '__enabled', elementIndex: 0, normalized: 0
  }), true);
  assert.equal(plugin.enabled, false, 'the host delta disables the plug-in');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:__enabled:0'), 0);

  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(automationEditPayloads(hostCalls).length, 0,
    'an already adopted enable state does not echo back as a gesture');
});

test('a reopened editor enable toggle emits exactly one node-enable gesture', async () => {
  const { hostCalls, manager, plugin, port } = await createRestoredEditorFixture();

  plugin.enabled = false;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  const edits = automationEditPayloads(hostCalls);
  assert.equal(edits.length, 1,
    'the restored baseline covers __enabled, so the first toggle is a real gesture');
  assert.equal(edits[0].parameterKey, '__enabled');
  assert.equal(edits[0].normalized, 0);
  await new Promise(resolve => setTimeout(resolve, 15));

  const disabled = {
    id: 18,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: false,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(next) { this.parameters = { ...next }; },
    setEnabled(enabled) { this.enabled = enabled; }
  };
  manager.pipelineA = [plugin, disabled];
  manager.seedRestoredAutomationBaseline();
  await port.postMessage({ type: 'updatePlugin', plugin: disabled });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(automationEditPayloads(hostCalls).filter(edit =>
    edit.pluginId === 18).length, 0,
  'an effect restored in the disabled state never emits an untouched gesture');
});

test('a host node-enable delta drives the upstream transition without echoing', async () => {
  const { context, hostCalls, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const toggles = [];
  context.document.querySelector = selector =>
    selector === '.pipeline-item[data-plugin-id="17"] .toggle-button'
      ? { classList: { toggle: (name, force) => toggles.push([name, force]) } }
      : null;
  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: true,
    animating: true,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(next) { this.parameters = { ...next }; },
    // Mirrors PluginBase.setEnabled: assign, publish the update, resync the redraw loop.
    setEnabled(enabled) {
      if (this.enabled === enabled) return;
      this.enabled = enabled;
      port.postMessage({ type: 'updatePlugin', plugin: this });
      this.animating = enabled;
    }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;

  assert.equal(manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: '__enabled', elementIndex: 0, normalized: 0
  }), true);
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(plugin.enabled, false);
  assert.equal(plugin.animating, false,
    'the upstream transition stops the redraw loop instead of leaving it orphaned');
  assert.deepEqual(toggles, [['off', true]], 'the pipeline item toggle reflects the host state');
  assert.deepEqual(hostCalls, [], 'the applied host state never echoes back to the native side');
  assert.equal(manager.hostAutomationApplyDepth, 0);

  assert.equal(manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: '__enabled', elementIndex: 0, normalized: 1
  }), true);
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(plugin.animating, true, 'returning to enabled restarts the redraw loop');
  assert.deepEqual(toggles[1], ['off', false]);
  assert.deepEqual(hostCalls, []);
});

function createEchoingPluginFixture({ type = 'DCOffsetPlugin', name = 'DC Offset',
  parameters = { of: 0 }, retain = next => next } = {}) {
  const fixture = createNativePort();
  const { context, port } = fixture;
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(',
      source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  // Mirrors PluginBase: every accepted mutation republishes the full image, and
  // retain() stands for the coercion a plug-in applies to the value it is given.
  const plugin = {
    id: 17,
    type,
    name,
    enabled: true,
    parameters: { ...parameters },
    getParameters() { return { ...this.parameters }; },
    setParameters(next) {
      this.parameters = retain({ ...next });
      port.postMessage({ type: 'updatePlugin', plugin: this });
    },
    setEnabled(enabled) {
      if (this.enabled === enabled) return;
      this.enabled = enabled;
      port.postMessage({ type: 'updatePlugin', plugin: this });
    }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;
  port.rememberAdoptedPlugin('A', plugin);
  return { ...fixture, manager, plugin };
}

// A plug-in update that cannot reuse the running instances rebuilds the whole
// native pipeline inside the request, so an answer can take far longer than a
// drag's own cadence. Nothing waits on it: the value was the plug-in's own when
// it was sent, so the slow answer only confirms what both sides already hold.
test('a slow but answered request needs nothing taken back', async () => {
  const { context, hostCalls, plugin, port } = createEchoingPluginFixture();
  let answer = null;
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    if (type !== 'pipeline/updatePlugin') return { ok: true };
    return new Promise(resolve => { answer = resolve; });
  };

  plugin.parameters.of = 0.5;
  void port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(plugin.parameters.of, 0.5,
    'the still-unanswered gesture is not moved under the user');

  answer({ ok: true });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(plugin.parameters.of, 0.5,
    'and the answer leaves it exactly there');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75);
  assert.equal(hostCalls.filter(call => call.type === 'pipeline/updatePlugin').length, 1,
    'one gesture costs one request, however long the native side takes');
});

test('an enable gesture the host will not record still stays toggled', async () => {
  const { context, hostCalls, plugin, port } = createEchoingPluginFixture();
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    return { ok: true };
  };

  plugin.enabled = false;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(plugin.enabled, false, 'the node the user switched off stays off');
  assert.equal(hostCalls.filter(call => call.type === 'pipeline/updatePlugin').length, 1,
    'and the node is not put back into the native graph behind the user');
  assert.deepEqual(automationEditPayloads(hostCalls).map(edit =>
    [edit.parameterKey, edit.normalized]), [['__enabled', 0]],
  'the one toggle the user made is the only node-enable gesture that travels');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:__enabled:0'), 0);
});

// A host is free to record some lanes and not others -- one armed for Write and
// one not. Neither answer changes what the plug-in plays: every gesture of the
// bundle is the plug-in's own value.
test('a bundle the host records only in part keeps every gesture in it', async () => {
  const { context, hostCalls, port } = createNativePort();
  const reconciled = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', enabled: true, parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.pipelineB = [];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
  port.rememberAdoptedPlugin('A', plugin);
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    return { ok: true };
  };

  plugin.parameters.of = 0.5;
  plugin.enabled = false;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 15));

  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.parameterKey),
    ['of', '__enabled'],
    'one request carries every gesture the frame collected');
  assert.deepEqual(reconciled, [], 'and none of them is put back');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75);
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:__enabled:0'), 0);
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
    'nothing is sent a second time');
});

// Change detection re-derives the normalized value from the plug-in's own
// storage, so the baseline has to hold that canonical form. A logarithmic
// frequency is not a fixed point of the normalized -> plain -> packed -> plain
// -> normalized round trip: a baseline holding the raw host number would read
// the very next image of that plug-in as a gesture the user never made.
test('a host value of a lossy descriptor is adopted in its canonical storage form',
  async () => {
    const fixture = createEchoingPluginFixture({
      type: 'AutoFilterPlugin', name: 'Auto Filter', parameters: { lf: 99.92 }
    });
    const { context, hostCalls, manager, plugin } = fixture;
    const { port } = fixture;
    const identity = 'A:17:AutoFilterPlugin:lf:0';
    const descriptor = context.DSP_AUTOMATION_CATALOG.AutoFilterPlugin
      .find(candidate => candidate.key === 'lf');
    assert.equal(descriptor.normalization, 'log');
    const canonical = value => context.normalizeDSPAutomationValue(descriptor,
      context.unpackDSPAutomationValue(descriptor, value));
    const played = canonical(1000);
    assert.equal(Object.is(context.packDSPAutomationValue(descriptor,
      context.denormalizeDSPAutomationValue(descriptor, played)), 1000), false,
    'the value exercises a storage round trip that does not return the same number');

    manager.applyHostAutomationDelta({
      pipeline: 'A', pluginId: 17, pluginType: 'AutoFilterPlugin',
      parameterKey: 'lf', elementIndex: 0, normalized: played
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(port.adoptedAutomationValues.get(identity),
      canonical(plugin.parameters.lf),
      'the baseline holds the value the plug-in actually stores');
    assert.deepEqual(hostCalls, [],
      'and the host value never travels back out as a gesture of its own');
  });

// The same invariant where the plug-in itself coerces the write. Mirrors
// G726ADPCMSimulatorPlugin: the value is snapped to a 0.1 grid, so what the
// plug-in retains is not what the write asked it to store.
test('a host value a quantizing plug-in cannot retain is adopted in the form it kept',
  async () => {
    const fixture = createEchoingPluginFixture({
      type: 'G726ADPCMSimulatorPlugin',
      name: 'G726 ADPCM Simulator',
      parameters: { re: -3 },
      retain: next => ({ ...next, re: Math.round(next.re * 10) / 10 })
    });
    const { context, hostCalls, manager, plugin, port } = fixture;
    const identity = 'A:17:G726ADPCMSimulatorPlugin:re:0';
    const descriptor = context.DSP_AUTOMATION_CATALOG.G726ADPCMSimulatorPlugin
      .find(candidate => candidate.key === 're');
    const canonical = value => context.normalizeDSPAutomationValue(descriptor,
      context.unpackDSPAutomationValue(descriptor, value));
    const asked = 0.765;
    const written = context.packDSPAutomationValue(descriptor,
      context.denormalizeDSPAutomationValue(descriptor, asked));
    const snapped = Math.round(written * 10) / 10;
    assert.equal(Object.is(written, snapped), false,
      'the write asks for a value off the grid the plug-in snaps to');

    manager.applyHostAutomationDelta({
      pipeline: 'A', pluginId: 17, pluginType: 'G726ADPCMSimulatorPlugin',
      parameterKey: 're', elementIndex: 0, normalized: asked
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(plugin.parameters.re, snapped,
      'the plug-in retains its own snapped value');
    assert.equal(port.adoptedAutomationValues.get(identity), canonical(snapped),
      'and the baseline holds that value, not the one the write asked for');
    assert.notEqual(port.adoptedAutomationValues.get(identity), asked,
      'the two really do differ, so the re-derivation is what is under test');
    assert.deepEqual(hostCalls, [],
      'so the very next image of the plug-in reports no gesture at all');
  });

test('a failed plugin update reconciles without republishing to the native pipeline', async () => {
  const { context, hostCalls, plugin, port } = createEchoingPluginFixture();
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    throw new Error('rejected');
  };

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(plugin.parameters.of, 0);
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
    'a value the native side never accepted needs no correction sent back to it');
});

test('a failed rebuild reconciles without republishing to the native pipeline', async () => {
  const { context, hostCalls, plugin, port } = createEchoingPluginFixture();
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    throw new Error('rejected');
  };

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugins', plugins: [plugin] });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(plugin.parameters.of, 0);
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/rebuild'],
    'a rejected rebuild leaves the native image untouched, so no echo is needed');
});

// Two requests for the same target can be in flight at once, and nothing
// promises the answers come back in the order they were sent. The value is
// adopted where the change is detected instead, so the answers decide nothing
// and the baseline can never be walked backwards by a stale one.
test('an answer arriving after a newer gesture cannot move the baseline back', async () => {
  const { context, hostCalls, port } = createNativePort();
  const pendingResponses = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', enabled: true, parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.pipelineB = [];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = () => {};
  port.rememberAdoptedPlugin('A', plugin);
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    if (type !== 'pipeline/updatePlugin' || !payload.automationEdits?.length) {
      return { ok: true };
    }
    return new Promise(resolve => pendingResponses.push(resolve));
  };

  plugin.parameters.of = 0.5;
  // Neither request is answered yet, so both gestures stay in flight.
  void port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));
  plugin.parameters.of = 0.25;
  void port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  const edits = automationEditPayloads(hostCalls);
  assert.equal(edits.length, 2, 'both knob positions were sent while the host stayed silent');
  assert.equal(pendingResponses.length, 2);

  // The newer gesture is answered first; the stale one arrives afterwards.
  pendingResponses[1]({ ok: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  const identity = 'A:17:DCOffsetPlugin:of:0';
  assert.equal(port.adoptedAutomationValues.get(identity), edits[1].normalized);

  pendingResponses[0]({ ok: true });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(port.adoptedAutomationValues.get(identity), edits[1].normalized,
    'the superseded response leaves the latest adopted value untouched');
});

// One pointer drag: the DOM emits an input event per mouse report, so several
// full images of the same plug-in are published inside a single displayed frame.
function createDragFixture() {
  const fixture = createNativePort();
  const { context, port } = fixture;
  const frames = [];
  context.requestAnimationFrame = callback => frames.push(callback);
  context.cancelAnimationFrame = handle => { frames[handle - 1] = null; };
  const plugins = [17, 18].map(id => ({
    id, type: 'DCOffsetPlugin', enabled: true, parameters: { of: 0 }
  }));
  port.owner.pipelineA = plugins;
  port.owner.pipelineB = [];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = () => {};
  port.rememberAdoptedPlugin('A', plugins[0]);
  port.rememberAdoptedPlugin('A', plugins[1]);
  const [descriptor] = context.DSP_AUTOMATION_CATALOG.DCOffsetPlugin;
  const drag = (plugin, value) => {
    plugin.parameters.of = value;
    return port.postMessage({ type: 'updatePlugin', plugin });
  };
  const normalized = value => context.normalizeDSPAutomationValue(descriptor,
    context.unpackDSPAutomationValue(descriptor, value));
  return { ...fixture, drag, frames, normalized, plugins };
}

test('a drag coalesces into one plug-in update per frame and lands on its last value', async () => {
  const { drag, frames, hostCalls, normalized, plugins, port } = createDragFixture();
  const positions = [0.1, 0.2, 0.3, 0.4];
  const dispatched = positions.map(value => drag(plugins[0], value));

  assert.deepEqual(hostCalls, [], 'no bridge round trip is made before the frame');
  assert.equal(frames.length, 1, 'the whole burst arms a single frame');

  frames[0]();
  await Promise.all(dispatched);

  const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  assert.equal(updates.length, 1, 'the burst becomes one plug-in update');
  assert.equal(updates[0].payload.plugin.parameters.of, 0.4,
    'the value the drag ended on is the one the DSP receives');
  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.normalized),
    positions.map(normalized),
    'every gesture of the drag still reaches the host, in the order it was made');
  assert.deepEqual(Array.from(updates[0].payload.automationEdits, edit => edit.normalized),
    positions.map(normalized),
    'the whole frame of gestures travels inside the one image it belongs to');
  assert.equal(port.pendingPluginUpdates.size, 0);
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'),
    normalized(0.4), 'the gesture the drag settled on becomes the adopted baseline');
});

// A frame coalesces every value a drag emitted, so a failed frame carries
// several edits for the same identity -- and each one names only the value the
// edit before it replaced. Applying them in turn leaves the editor on the
// second-to-last value of the frame while the native side still holds the value
// the frame started from. The editor and its baseline then agree, so change
// detection emits nothing and nothing ever corrects the disagreement.
test('a failed frame returns each identity to the value the native side holds',
  async () => {
    const { context, drag, frames, hostCalls, normalized, plugins, port } =
      createDragFixture();
    const [descriptor] = context.DSP_AUTOMATION_CATALOG.DCOffsetPlugin;
    const identity = 'A:17:DCOffsetPlugin:of:0';
    const reconciled = [];
    port.owner.applyHostAutomationDelta = delta => {
      reconciled.push(delta);
      plugins[0].parameters.of = context.packDSPAutomationValue(descriptor,
        context.denormalizeDSPAutomationValue(descriptor, delta.normalized));
      port.adoptedAutomationValues.set(identity, delta.normalized);
    };

    // The first frame of the drag is answered, so the native side holds the
    // value that frame ended on.
    context.window.dispatch('pointerdown');
    const answered = [0.1, 0.2].map(value => drag(plugins[0], value));
    frames[0]();
    await Promise.all(answered);
    assert.equal(port.adoptedAutomationValues.get(identity), normalized(0.2),
      'the answered frame leaves both sides on the value it ended on');

    // pipeline/updatePlugin genuinely answers false when the native rebuild or
    // the latency synchronization inside it fails.
    context.window.__effetuneHostCall = async (type, payload) => {
      hostCalls.push({ type, payload });
      if (type === 'pipeline/updatePlugin') throw new Error('native rebuild refused');
      return { ok: true };
    };
    const refused = [0.3, 0.4, 0.5].map(value => drag(plugins[0], value));
    frames[1]();
    await Promise.all(refused);

    const failed = hostCalls.filter(call => call.type === 'pipeline/updatePlugin').pop();
    assert.equal(failed.payload.automationEdits.length, 3,
      'the failed frame really did carry three edits for the one identity');
    assert.deepEqual(reconciled.map(delta => delta.normalized), [normalized(0.2)],
      'the identity is returned to the value the native side holds, and only there');
    assert.ok(Math.abs(plugins[0].parameters.of - 0.2) < 1.0e-12,
      'the knob is put back where the native side still is');
    assert.equal(port.adoptedAutomationValues.get(identity), normalized(0.2),
      'and the baseline follows it, so the next real change is still detected');
  });

test('coalescing keeps the newest image of every plug-in the frame touched', async () => {
  const { drag, frames, hostCalls, plugins } = createDragFixture();
  const dispatched = [
    drag(plugins[0], 0.1),
    drag(plugins[1], 0.2),
    drag(plugins[0], 0.3)
  ];

  frames[0]();
  await Promise.all(dispatched);

  const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  assert.deepEqual(updates.map(call => [call.payload.plugin.id, call.payload.plugin.parameters.of]),
    [[17, 0.3], [18, 0.2]],
    'a second plug-in edited in the same frame is never dropped by the first');
});

test('a hidden editor still publishes the value a gesture ended on', async () => {
  const { context, drag, frames, hostCalls, plugins } = createDragFixture();
  // A WebView the host stopped painting runs no animation frames, so a gesture
  // that ended just before it was hidden must not stay queued behind one.
  context.document.hidden = true;

  drag(plugins[0], 0.1);
  await drag(plugins[0], 0.4);

  assert.equal(frames.length, 0, 'an unpainted editor is never waited on for a frame');
  const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].payload.plugin.parameters.of, 0.4);
});

test('an editor hidden mid-gesture flushes instead of waiting for a frame', async () => {
  const { context, drag, frames, hostCalls, plugins } = createDragFixture();
  const dispatched = drag(plugins[0], 0.4);
  assert.equal(frames.length, 1, 'a painted editor waits for its next frame');

  // The host hides the editor before that frame is ever painted.
  context.document.hidden = true;
  context.document.dispatch('visibilitychange');
  await dispatched;

  assert.equal(frames[0], null, 'the frame that will never run is cancelled');
  const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  assert.equal(updates.length, 1, 'the value the gesture ended on is not stranded');
  assert.equal(updates[0].payload.plugin.parameters.of, 0.4);
});

test('a frame that is never painted still publishes before the deadline', async () => {
  const { drag, frames, hostCalls, plugins, port } = createDragFixture();
  // An offscreen or fully occluded WebView keeps document.hidden false and runs
  // no animation frames at all, so the armed frame below never arrives.
  port.pluginUpdateFlushDeadlineMs = 5;

  const dispatched = drag(plugins[0], 0.4);
  assert.equal(frames.length, 1, 'a painted editor is still preferred to the deadline');
  assert.deepEqual(hostCalls, []);

  // Only the deadline can settle this: the frame callback is never invoked.
  let timeout;
  try {
    assert.equal(await Promise.race([
      dispatched.then(() => 'published'),
      new Promise(resolve => { timeout = setTimeout(() => resolve('stranded'), 2000); })
    ]), 'published', 'a pending update without a frame has a deadline of its own');
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(frames[0], null, 'the frame that never ran is cancelled');
  const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  assert.equal(updates.length, 1, 'the value the gesture ended on is not stranded');
  assert.equal(updates[0].payload.plugin.parameters.of, 0.4);
});

test('an editor being torn down publishes the value the last gesture ended on', async () => {
  const { context, drag, frames, hostCalls, plugins, port } = createDragFixture();
  const dispatched = drag(plugins[0], 0.4);
  assert.equal(frames.length, 1);

  // Closing the editor destroys the page outright, so the pending frame has to
  // leave before it rather than after.
  context.window.dispatch('pagehide');
  await dispatched;

  assert.equal(frames[0], null, 'the frame that will never run is cancelled');
  const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].payload.plugin.parameters.of, 0.4);

  port.close();
  assert.equal(context.window.hasListener('pagehide'), false,
    'a closed port releases the listeners that publish for it');
  assert.equal(context.document.hasListener('visibilitychange'), false);
});

test('a later pipeline rebuild never overtakes a coalesced plug-in update', async () => {
  const { drag, hostCalls, plugins, port } = createDragFixture();
  const dispatched = drag(plugins[0], 0.5);

  await port.postMessage({ type: 'updatePlugins', plugins });
  await dispatched;

  assert.deepEqual(
    hostCalls.map(call => call.type).filter(type => type.startsWith('pipeline/')),
    ['pipeline/updatePlugin', 'pipeline/rebuild'],
    'the deferred image is published before the rebuild that replaces it');
  assert.equal(port.pendingPluginUpdates.size, 0);
});

// A frame the editor is still waiting on, with the plug-in reachable through the
// owner so the flush can read it back instead of trusting its own snapshot.
function createPendingFrameFixture() {
  const fixture = createEchoingPluginFixture();
  const frames = [];
  fixture.context.requestAnimationFrame = callback => frames.push(callback);
  fixture.context.cancelAnimationFrame = handle => { frames[handle - 1] = null; };
  return { ...fixture, frames };
}

test('a pending frame publishes the host value written while it waited', async () => {
  const { frames, hostCalls, manager, plugin, port } = createPendingFrameFixture();

  // The user moves the knob; the image is queued for the next frame.
  plugin.parameters.of = 0.5;
  const dispatched = port.postMessage({ type: 'updatePlugin', plugin });
  assert.equal(frames.length, 1, 'the gesture waits for its frame');
  assert.deepEqual(hostCalls, []);

  // The host writes the authoritative value into the plug-in before that frame.
  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: 'of', elementIndex: 0, normalized: 0.875
  });
  assert.equal(plugin.parameters.of, 0.75, 'the host value reaches the plug-in');

  frames[0]();
  await dispatched;

  const updates = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].payload.plugin.parameters.of, 0.75,
    'the frame publishes the plug-in as it stands, not the snapshot the event took, ' +
    'so the host value is not carried back out of the native pipeline');
});

test('host automation deltas are written into the plug-in before the pending frame leaves',
  async () => {
    const { frames, hostCalls, manager, plugin, port } = createPendingFrameFixture();

    plugin.parameters.of = 0.25;
    const dispatched = port.postMessage({ type: 'updatePlugin', plugin });
    assert.deepEqual(hostCalls, [], 'nothing has reached the native side yet');

    manager.applyHostAutomationDeltas([{
      pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
      parameterKey: 'of', elementIndex: 0, normalized: 0.875
    }]);

    assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin'],
      'the queued frame still leaves inside this call, ahead of every later message');
    assert.equal(frames[0], null, 'the frame it no longer needs is cancelled');
    // The flush re-reads the plug-in it publishes, so flushing after the deltas
    // were written is the only order in which that re-read can carry them. A
    // flush that ran first would send the frame before them, and updatePlugin
    // never overlays, so the native state document would keep the stale value
    // until that lane publishes a point again.
    assert.equal(hostCalls[0].payload.plugin.parameters.of, 0.75,
      'the published image holds the host value, not the frame before it');
    assert.deepEqual(Array.from(hostCalls[0].payload.automationEdits,
      edit => edit.normalized), [0.625],
    'and the gesture the user made still travels with it, unthinned');
    await dispatched;
  });

test('the gestures of one frame travel in the order they happened', async () => {
  const { context, frames, hostCalls, plugin, port } = createPendingFrameFixture();
  const [descriptor] = context.DSP_AUTOMATION_CATALOG.DCOffsetPlugin;
  const normalized = value => context.normalizeDSPAutomationValue(descriptor,
    context.unpackDSPAutomationValue(descriptor, value));

  // A drag emits its next event about 8 ms later, well inside the same frame.
  plugin.parameters.of = 0.25;
  port.postMessage({ type: 'updatePlugin', plugin });
  plugin.parameters.of = 0.5;
  const dispatched = port.postMessage({ type: 'updatePlugin', plugin });
  assert.equal(frames.length, 1, 'both messages share the one queued frame');

  frames[0]();
  await dispatched;

  const [update] = hostCalls.filter(call => call.type === 'pipeline/updatePlugin');
  // The native side applies the array from the front, so the entry it ends on is
  // the value the block-start pin keeps playing. A value kept anywhere but this
  // one ordered list would be applied out of turn, and the knob would show one
  // value while the DSP played another.
  assert.deepEqual(Array.from(update.payload.automationEdits, edit => edit.normalized),
    [normalized(0.25), normalized(0.5)],
    'every value the frame collected travels, in the order the user made them');
  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), normalized(0.5),
    'the value the frame ended on is the adopted one');
});

test('the deltas one packet carries for a plug-in cost a single parameter write', () => {
  const { context, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(',
      source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const descriptors = ['md', 'rt'].map(key =>
    context.DSP_AUTOMATION_CATALOG.PhaserPlugin.find(descriptor => descriptor.key === key));
  assert.equal(descriptors.length, 2, 'the plug-in exposes several automation lanes');
  assert.equal(descriptors[0]?.kind, 'enum', 'Phaser mode is the public enum lane');
  assert.equal(descriptors[1]?.normalization, 'log', 'Phaser rate remains numeric storage');
  const writes = [];
  // Mirrors the upstream parameter wrapper: every write packs the plug-in's whole
  // parameter image, which is the cost a take moving several lanes multiplies.
  const createPlugin = id => ({
    id,
    type: 'PhaserPlugin',
    name: 'Phaser',
    enabled: true,
    parameters: Object.fromEntries(context.DSP_AUTOMATION_CATALOG.PhaserPlugin
      .map(descriptor => [descriptor.field, descriptor.default])),
    getParameters() { return { ...this.parameters }; },
    setParameters(next) { this.parameters = { ...next }; writes.push(this.id); }
  });
  const moved = createPlugin(23);
  const other = createPlugin(24);
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [moved, other],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;
  const delta = (pluginId, descriptor, normalized) => ({
    pipeline: 'A',
    pluginId,
    pluginType: 'PhaserPlugin',
    parameterKey: descriptor.key,
    elementIndex: descriptor.element,
    normalized
  });

  manager.applyHostAutomationDeltas([
    delta(23, descriptors[0], 1),
    delta(24, descriptors[0], 0),
    delta(23, descriptors[1], 0.3)
  ]);

  assert.deepEqual(writes, [23, 24],
    'each plug-in in the packet is written once, however many of its lanes moved');
  for (const [index, descriptor] of descriptors.entries()) {
    const normalized = [1, 0.3][index];
    const storageValue = moved.parameters[descriptor.field];
    const retained = descriptor.kind === 'enum' || descriptor.kind === 'bool'
      ? storageValue : context.unpackDSPAutomationValue(descriptor, storageValue);
    assert.equal(port.adoptedAutomationValues.get(`A:23:PhaserPlugin:${descriptor.key}:0`),
      context.normalizeDSPAutomationValue(descriptor, retained),
      'every lane of the batched write still adopts the value the plug-in retained');
    assert.equal(storageValue, descriptor.kind === 'enum'
      ? descriptor.values.at(-1)
      : context.packDSPAutomationValue(
        descriptor, context.denormalizeDSPAutomationValue(descriptor, normalized)),
    'and every lane still reaches the plug-in in its public or numeric storage form');
  }
  assert.equal(other.parameters[descriptors[0].field], descriptors[0].default);
});

test('restored lane ranges govern playback, first edits and packed UI updates', async () => {
  const { context, hostCalls, port } = createNativePort();
  const start = source.indexOf('  applyHostAutomationDeltas(');
  const end = source.indexOf('\n  async synchronizeNativeContext(', start);
  vm.runInNewContext(`this.Manager = class {${source.slice(start, end)}\n};`, context);
  const plugin = (id, type, parameters) => ({
    id, type, parameters,
    getParameters() { return { ...this.parameters }; },
    setParameters(update) { Object.assign(this.parameters, update); },
    getWorkletPluginData(values) {
      return { id, type, parameters: values, wasmParams: new Float32Array([values.wf || 0]) };
    }
  });
  const mode = plugin(1, 'JustIntonationPlugin', { md: 'Major' });
  const tape = plugin(2, 'CassetteArtifactsPlugin', { wf: 0.2 });
  const current = plugin(3, tape.type, { wf: 0.2 });
  const manager = Object.assign(new context.Manager(), port.owner, {
    pipelineA: [mode, tape, current], hostAutomationApplyDepth: 0, nativePort: port
  });
  delete manager.applyHostAutomationDeltas;
  port.owner = manager;
  const lane = (target, parameterKey, stepCount) => ({
    pipeline: 'A', pluginId: target.id, pluginType: target.type,
    parameterKey, elementIndex: 0, maximum: 1, stepCount
  });
  const ranges = [lane(mode, 'md', 1), lane(tape, 'wf', 0)];
  port.restoreAutomationRanges(ranges);
  for (const target of manager.pipelineA) port.rememberAdoptedPlugin('A', target);
  mode.parameters.md = 'Minor';
  tape.parameters.wf = current.parameters.wf = 0.75;
  for (const target of manager.pipelineA) await port.postMessage({ type: 'updatePlugin', plugin: target });
  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.normalized), [1, 0.75, 0.25]);
  const delta = ({ maximum, stepCount, ...identity }, normalized) => ({ ...identity, normalized });
  manager.applyHostAutomationDeltas([delta(ranges[0], 1), delta(ranges[1], 0.5)]);
  assert.equal(mode.parameters.md, 'Minor');
  assert.equal(tape.parameters.wf, 0.5);
  assert.equal(port.collectAutomationEdits('A', tape).length, 0);
  mode.parameters.md = 'Auto';
  tape.parameters.wf = 2;
  await port.postMessage({ type: 'updatePlugins', plugins: manager.pipelineA });
  assert.equal(mode.parameters.md, 'Minor');
  assert.equal(tape.parameters.wf, 1);
  const bulk = hostCalls.find(call => call.type === 'pipeline/rebuild').payload;
  assert.equal(bulk.plugins[1].parameters.wf, 1);
  assert.equal(bulk.plugins[1].wasmParams[0], 1);
  assert.deepEqual(Array.from(bulk.automationEdits, edit => edit.normalized), [1]);
});

test('public enum and bool automation survive gestures and host reflection', async () => {
  const { context, hostCalls, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(',
      source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const type = 'AMRadioSimulatorPlugin';
  const enumDescriptor = context.DSP_AUTOMATION_CATALOG[type]
    .find(descriptor => descriptor.key === 'sm');
  const boolDescriptor = context.DSP_AUTOMATION_CATALOG[type]
    .find(descriptor => descriptor.key === 'rd');
  assert.deepEqual({ key: enumDescriptor?.key, kind: enumDescriptor?.kind,
    default: enumDescriptor?.default, values: Array.from(enumDescriptor?.values || []) },
  { key: 'sm', kind: 'enum', default: 'Mono', values: ['Mono', 'C-QUAM'] });
  assert.deepEqual({ key: boolDescriptor?.key, kind: boolDescriptor?.kind,
    default: boolDescriptor?.default },
  { key: 'rd', kind: 'bool', default: true });

  let writes = 0;
  const plugin = {
    id: 31,
    type,
    name: 'AM Radio Simulator',
    enabled: true,
    parameters: Object.fromEntries(context.DSP_AUTOMATION_CATALOG[type]
      .map(descriptor => [descriptor.field, descriptor.default])),
    getParameters() { return { ...this.parameters }; },
    setParameters(parameters) { this.parameters = { ...parameters }; writes += 1; }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;
  port.rememberAdoptedPlugin('A', plugin);

  plugin.parameters[enumDescriptor.field] = 'C-QUAM';
  plugin.parameters[boolDescriptor.field] = false;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));
  const edits = automationEditPayloads(hostCalls);
  assert.deepEqual(edits.map(({ parameterKey, elementIndex, normalized, beginGesture, endGesture }) =>
    ({ parameterKey, elementIndex, normalized, beginGesture, endGesture })), [
    { parameterKey: 'rd', elementIndex: 0, normalized: 0, beginGesture: true, endGesture: true },
    { parameterKey: 'sm', elementIndex: 0, normalized: 1, beginGesture: true, endGesture: true }
  ], 'both public values become their host gestures without numeric packing');

  plugin.parameters[enumDescriptor.field] = enumDescriptor.default;
  plugin.parameters[boolDescriptor.field] = boolDescriptor.default;
  writes = 0;
  manager.applyHostAutomationDeltas(edits);
  assert.equal(writes, 1, 'one host packet writes the plug-in once for both public lanes');
  assert.deepEqual({ [enumDescriptor.field]: plugin.parameters[enumDescriptor.field],
    [boolDescriptor.field]: plugin.parameters[boolDescriptor.field] },
  { [enumDescriptor.field]: 'C-QUAM', [boolDescriptor.field]: false },
  'host reflection restores the upstream public enum string and boolean');
  assert.equal(port.adoptedAutomationValues.get(`A:31:${type}:${enumDescriptor.key}:0`), 1);
  assert.equal(port.adoptedAutomationValues.get(`A:31:${type}:${boolDescriptor.key}:0`), 0);
});

test('host automation application suppresses the WebView update echo', () => {
  const helperStart = source.indexOf('const PLUGIN_UPDATE_FLUSH_DEADLINE_MS');
  const helperEnd = source.indexOf('\nclass NativePort', helperStart);
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  const catalog = catalogExports();
  const [descriptor] = catalog.DSP_AUTOMATION_CATALOG.DCOffsetPlugin;
  assert.equal(descriptor.key, 'of');
  assert.equal(descriptor.publicName, 'offset');
  const context = { ...catalog };
  vm.runInNewContext(`${source.slice(helperStart, helperEnd)}\n` +
    `this.Manager = class {${classBody}\n};`, context);
  let updates = 0;
  const plugin = {
    id: 17,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(parameters) {
      this.parameters = parameters;
      updates += 1;
    }
  };
  const manager = new context.Manager();
  manager.pipelineA = [plugin];
  manager.pipelineB = [];
  manager.hostAutomationApplyDepth = 0;
  manager.nativePort = {
    adoptedAutomationValues: new Map(),
    automationRanges: new Map(),
    deferredHostAutomationDeltas: new Map()
  };

  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: descriptor.key, elementIndex: 0, normalized: 0.75
  });
  assert.equal(updates, 1);
  assert.equal(plugin.parameters.of, 0.5);
  assert.equal(manager.hostAutomationApplyDepth, 0);
  assert.equal(manager.nativePort.adoptedAutomationValues.get(
    'A:17:DCOffsetPlugin:of:0'), 0.75);
});

test('host automation refreshes the plug-in UI controls once per frame', () => {
  const { context, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const frames = [];
  context.requestAnimationFrame = callback => frames.push(callback);
  let syncs = 0;
  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: true,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(next) { this.parameters = { ...next }; },
    // The upstream write-back from the plug-in model to its DOM controls.
    syncUIControls() { syncs += 1; }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;

  // One automation take arriving at the telemetry rate.
  for (let index = 0; index < 4; ++index) {
    manager.applyHostAutomationDelta({
      pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
      parameterKey: 'of', elementIndex: 0, normalized: 0.5 + index / 100
    });
  }

  assert.ok(Math.abs(plugin.parameters.of - 0.06) < 1e-9,
    'every replayed value still reaches the plug-in model');
  assert.equal(syncs, 0, 'the delta stream never redraws the controls inline');
  assert.equal(frames.length, 1, 'the whole burst is coalesced into a single frame');

  frames[0]();
  assert.equal(syncs, 1, 'one redraw carries the value the burst settled on');

  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: 'of', elementIndex: 0, normalized: 0.75
  });
  assert.equal(frames.length, 2, 'a later delta arms the next frame');
  frames[1]();
  assert.equal(syncs, 2);
});

test('applying a host value suppresses the upstream parameter history', () => {
  const { context, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const suppressed = [];
  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: true,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    // Mirrors the pipeline wrapper: an undo entry is saved every 500 ms of
    // parameter changes unless the plug-in carries the suppression flag.
    setParameters(next) {
      this.parameters = { ...next };
      suppressed.push(this._suppressParameterHistory === true);
    },
    setEnabled(enabled) {
      this.enabled = enabled;
      suppressed.push(this._suppressParameterHistory === true);
    }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;

  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: 'of', elementIndex: 0, normalized: 0.75
  });
  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: '__enabled', elementIndex: 0, normalized: 0
  });

  assert.deepEqual(suppressed, [true, true],
    'a replayed automation take never fills the undo history');
  assert.equal(plugin._suppressParameterHistory, false,
    'the suppression is released once the applied value settles');
});

// Mirrors the upstream pipeline parameter wrapper's undo bookkeeping: a change
// session opens with an immediate save, any pending trailing save is cleared
// unconditionally (the stale handle is left assigned, as upstream leaves it),
// and the trailing save is re-armed only while history is not suppressed.
function createParameterHistoryFixture() {
  const { context, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const saves = [];
  const armed = new Set();
  let nextTimer = 0;
  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: true,
    parameters: { of: 0 },
    saveStateTimeout: null,
    paramChangeStarted: false,
    getParameters() { return { ...this.parameters }; },
    updateParameters() {
      const suppressHistory = this._suppressParameterHistory === true;
      if (!suppressHistory && !this.paramChangeStarted) {
        saves.push('immediate');
        this.paramChangeStarted = true;
      }
      if (this.saveStateTimeout) armed.delete(this.saveStateTimeout);
      if (!suppressHistory) {
        this.saveStateTimeout = ++nextTimer;
        armed.add(this.saveStateTimeout);
      }
    },
    setParameters(next) {
      this.parameters = { ...next };
      this.updateParameters();
    },
    setEnabled(enabled) {
      this.enabled = enabled;
      this.updateParameters();
    }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;
  return {
    manager,
    plugin,
    saves,
    // What the 500 ms timer would do -- but only if it was never cleared.
    flushTrailingSave() {
      if (!armed.has(plugin.saveStateTimeout)) return false;
      armed.delete(plugin.saveStateTimeout);
      plugin.saveStateTimeout = null;
      plugin.paramChangeStarted = false;
      saves.push('trailing');
      return true;
    }
  };
}

test('a host echo leaves the pending undo save of a user gesture armed', () => {
  const { manager, plugin, saves, flushTrailingSave } = createParameterHistoryFixture();

  // The user drags the control: the wrapper saves the opening state and arms the
  // trailing save that will record the value the drag settled on.
  plugin.setParameters({ of: 0.5 });
  assert.deepEqual(saves, ['immediate']);

  // Every gesture now draws a host delta back, and applying it runs suppressed.
  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: 'of', elementIndex: 0, normalized: 0.75
  });
  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: '__enabled', elementIndex: 0, normalized: 0
  });

  assert.equal(flushTrailingSave(), true,
    'the trailing save the drag armed survives the suppressed echoes');
  assert.deepEqual(saves, ['immediate', 'trailing'],
    'undo still holds the value the drag ended on');
});

test('replayed automation alone arms no undo save', () => {
  const { manager, saves, flushTrailingSave } = createParameterHistoryFixture();

  for (const normalized of [0.25, 0.5, 0.75]) {
    manager.applyHostAutomationDelta({
      pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
      parameterKey: 'of', elementIndex: 0, normalized
    });
  }
  manager.applyHostAutomationDelta({
    pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
    parameterKey: '__enabled', elementIndex: 0, normalized: 0
  });

  assert.equal(flushTrailingSave(), false, 'a replayed take arms no trailing save');
  assert.deepEqual(saves, [], 'a replayed take never fills the undo history');
});

test('applied log automation is canonical before an unrelated full update', async () => {
  const { context, hostCalls, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const descriptors = context.DSP_AUTOMATION_CATALOG.PhaserPlugin;
  const descriptor = descriptors.find(candidate => candidate.key === 'rt');
  assert.equal(descriptor.normalization, 'log');
  const parameters = Object.fromEntries(descriptors.map(candidate =>
    [candidate.field, candidate.default]));
  parameters.st = 4;
  const plugin = {
    id: 23,
    type: 'PhaserPlugin',
    name: 'Phaser',
    enabled: true,
    parameters,
    getParameters() { return { ...this.parameters }; },
    setParameters(next) { this.parameters = { ...next }; }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    pipelineA: [],
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;

  const delta = {
    pipeline: 'A', pluginId: plugin.id, pluginType: plugin.type,
    parameterKey: descriptor.key, elementIndex: descriptor.element, normalized: 0.1
  };
  assert.equal(manager.applyHostAutomationDelta(delta), false);
  const identity = 'A:23:PhaserPlugin:rt:0';
  assert.equal(port.adoptedAutomationValues.get(identity), 0.1,
    'a deferred native value remains raw until a plug-in can apply it');

  manager.pipelineA = [plugin];
  manager.applyHostAutomationDelta(port.deferredHostAutomationDeltas.get(identity));
  const canonical = context.normalizeDSPAutomationValue(descriptor,
    context.unpackDSPAutomationValue(descriptor, plugin.parameters.rt));
  assert.equal(Object.is(canonical, 0.1), false,
    'the real logarithmic descriptor exercises a non-identical numeric round trip');
  assert.equal(port.adoptedAutomationValues.get(identity), canonical,
    'the adopted baseline follows the plain value actually retained by the plug-in');

  plugin.parameters.st = 6;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(automationEditPayloads(hostCalls).length, 0,
    'an unrelated full update does not emit an edit for the untouched log parameter');
});

test('transformed storage automation round trips without echo or unrelated gestures', async () => {
  const { context, hostCalls, port } = createNativePort();
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const cases = [
    { type: 'TiltEQPlugin', key: 'f0', initialPacked: 6.91, targetPacked: Math.log(400) },
    { type: 'DigitalErrorEmulatorPlugin', key: 'be', initialPacked: -6, targetPacked: -8 },
    { type: 'G726ADPCMSimulatorPlugin', key: 're', initialPacked: -6, targetPacked: -4 },
    { type: 'SimpleJitterPlugin', key: 'rj', initialPacked: 100, targetPacked: 60 }
  ];
  const plugins = cases.map(({ type, key, initialPacked }, index) => ({
    id: 40 + index,
    type,
    name: type,
    enabled: true,
    parameters: { [key]: initialPacked, unrelated: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(parameters) { this.parameters = { ...parameters }; }
  }));
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: plugins,
    pipelineB: [],
    hostAutomationApplyDepth: 0,
    nativePort: port,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {}
  });
  port.owner = manager;

  for (let index = 0; index < cases.length; ++index) {
    const { type, key, initialPacked, targetPacked } = cases[index];
    const plugin = plugins[index];
    const descriptor = context.DSP_AUTOMATION_CATALOG[type]
      .find(candidate => candidate.key === key);
    assert.ok(descriptor, `${type}.${key} is present in the latest generated catalog`);
    const initialNormalized = context.normalizeDSPAutomationValue(
      descriptor, context.unpackDSPAutomationValue(descriptor, initialPacked));
    const initialRoundTrip = context.packDSPAutomationValue(descriptor,
      context.denormalizeDSPAutomationValue(descriptor, initialNormalized));
    assert.ok(Math.abs(initialRoundTrip - initialPacked) < 1e-12,
      `${type}.${key} converts storage -> public -> normalized -> public -> storage`);
    port.rememberAdoptedPlugin('A', plugin);
    const identity = `A:${plugin.id}:${type}:${key}:${descriptor.element}`;
    assert.equal(port.adoptedAutomationValues.get(identity), initialNormalized);

    const targetNormalized = context.normalizeDSPAutomationValue(
      descriptor, context.unpackDSPAutomationValue(descriptor, targetPacked));
    manager.applyHostAutomationDelta({
      pipeline: 'A', pluginId: plugin.id, pluginType: type,
      parameterKey: key, elementIndex: descriptor.element, normalized: targetNormalized
    });
    assert.ok(Math.abs(plugin.parameters[key] - targetPacked) < 1e-12,
      `${type}.${key} host normalized value is retained in packed plug-in storage`);
    assert.equal(port.adoptedAutomationValues.get(identity), targetNormalized);

    await port.postMessage({ type: 'updatePlugin', plugin });
    plugin.parameters.unrelated += 1;
    await port.postMessage({ type: 'updatePlugin', plugin });
  }

  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(automationEditPayloads(hostCalls).length, 0,
    'host deltas and unrelated full updates do not echo transformed automation gestures');
});

test('deferred host diagnostics surface actionable messages and clear once healed', () => {
  const classBody = source.slice(source.indexOf('  applyHostAutomationDeltas('),
    source.indexOf('\n  async synchronizeNativeContext(', source.indexOf('  applyHostAutomationDeltas(')));
  const messages = [];
  const errorDisplay = { textContent: '' };
  let pending = null;
  let handles = 0;
  const context = {
    window: {
      uiManager: {
        errorDisplay,
        setError: message => { errorDisplay.textContent = message; messages.push(message); },
        clearError: () => { errorDisplay.textContent = ''; }
      }
    },
    HOST_DIAGNOSTIC_VISIBLE_MS: 3000,
    setTimeout: callback => { pending = callback; return ++handles; },
    clearTimeout: handle => { if (handle === handles) pending = null; },
    DSP_AUTOMATION_CATALOG: {},
    automationIdentity() {},
    denormalizeDSPAutomationValue() {},
    writeAutomationPlain() {}
  };
  vm.runInNewContext(`this.Manager = class {${classBody}\n};`, context);
  const manager = new context.Manager();
  manager.applyHostDiagnostics([{
    code: 'automation-capacity-exhausted',
    message: 'No automation slots remain.'
  }]);
  manager.applyHostDiagnostics([]);
  assert.deepEqual(messages, ['No automation slots remain.']);
  assert.equal(errorDisplay.textContent, 'No automation slots remain.');

  // A processing transaction that recovers cannot retract its own notice, so a
  // diagnostic that stops repeating has to release the status line itself.
  assert.ok(pending, 'a delivered diagnostic schedules its own dismissal');
  pending();
  assert.equal(errorDisplay.textContent, '');

  manager.applyHostDiagnostics([{ code: 'audio-processing-failure', message: 'Second notice.' }]);
  context.window.uiManager.setError('Configuring audio devices...');
  pending();
  assert.equal(errorDisplay.textContent, 'Configuring audio devices...',
    'the dismissal never discards a status message that replaced the diagnostic');
});

test('outer plugin update failure reconciles every optimistic automation edit', async () => {
  const { context, hostCalls, port } = createNativePort();
  const reconciled = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.owner.pipelineB = [];
  port.owner.hostAutomationApplyDepth = 0;
  port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
  port.rememberAdoptedPlugin('A', plugin);
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    throw new Error('rejected');
  };

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });

  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin']);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].normalized, 0.5,
    'the host-adopted value replaces the rejected optimistic value');
});

// The counterpart of the failure above. A request that was answered at all --
// however the host answered the edit inside it -- reached the native side, so
// the value it carried is the plug-in's own and nothing is put back.
test('a host that will not record the gesture still leaves the user value in place',
  async () => {
    const { context, hostCalls, port } = createNativePort();
    const reconciled = [];
    const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
    port.owner.pipelineA = [plugin];
    port.owner.pipelineB = [];
    port.owner.hostAutomationApplyDepth = 0;
    port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
    port.rememberAdoptedPlugin('A', plugin);
    context.window.__effetuneHostCall = async (type, payload) => {
      hostCalls.push({ type, payload });
      return { ok: true };
    };

    plugin.parameters.of = 0.5;
    await port.postMessage({ type: 'updatePlugin', plugin });
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/updatePlugin']);
    assert.equal(automationEditPayloads(hostCalls).length, 1);
    assert.deepEqual(reconciled, [], 'nothing is put back');
    assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.75,
      'and the value the user asked for is the adopted authority');
  });

test('outer pipeline rebuild failure reconciles optimistic automation edits', async () => {
  const { context, hostCalls, port } = createNativePort();
  const reconciled = [];
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.currentPipeline = 'A';
  port.owner.pipelineA = [plugin];
  port.owner.pipelineB = [];
  port.owner.applyHostAutomationDelta = delta => reconciled.push(delta);
  port.rememberAdoptedPlugin('A', plugin);
  context.window.__effetuneHostCall = async (type, payload) => {
    hostCalls.push({ type, payload });
    throw new Error('rejected');
  };

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugins', plugins: [plugin] });

  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/rebuild']);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].normalized, 0.5);
});

test('successful pipeline rebuild adopts only the native authoritative snapshot', async () => {
  const { context, port } = createNativePort();
  const plugin = { id: 17, type: 'DCOffsetPlugin', parameters: { of: 0 } };
  port.owner.pipelineA = [plugin];
  port.rememberAdoptedPlugin('A', plugin);
  plugin.parameters.of = 0.5;
  port.owner.applyHostAutomationDeltas = deltas => {
    for (const delta of deltas || []) {
      port.adoptedAutomationValues.set('A:17:DCOffsetPlugin:of:0', delta.normalized);
    }
  };
  context.window.__effetuneHostCall = async () => ({
    ok: true,
    automationDeltas: [{
      pipeline: 'A', pluginId: 17, pluginType: 'DCOffsetPlugin',
      parameterKey: 'of', elementIndex: 0, normalized: 0.6
    }]
  });

  await port.postMessage({ type: 'updatePlugins', plugins: [plugin] });

  assert.equal(port.adoptedAutomationValues.get('A:17:DCOffsetPlugin:of:0'), 0.6,
    'the sent stale full image is not recorded as host-adopted after success');
});

test('a preset load names the bound targets it means to move', async () => {
  const { hostCalls, port } = createNativePort();
  const moved = { id: 17, type: 'DCOffsetPlugin', enabled: true, parameters: { of: 0 } };
  const untouched = { id: 18, type: 'DCOffsetPlugin', enabled: true, parameters: { of: 0.5 } };
  port.owner.pipelineA = [moved, untouched];
  port.rememberAdoptedPlugin('A', moved);
  port.rememberAdoptedPlugin('A', untouched);
  moved.parameters.of = 0.5;

  await port.postMessage({ type: 'updatePlugins', plugins: [moved, untouched] });

  const rebuild = hostCalls.find(call => call.type === 'pipeline/rebuild');
  assert.ok(rebuild, 'the preset load reaches the native side');
  assert.deepEqual(Array.from(rebuild.payload.automationEdits, edit => ({ ...edit })), [{
    pipeline: 'A',
    pluginId: 17,
    pluginType: 'DCOffsetPlugin',
    parameterKey: 'of',
    elementIndex: 0,
    normalized: 0.75,
    // A preset load is nobody's drag, so each target it names is a complete
    // touch of its own.
    beginGesture: true,
    endGesture: true
  }], 'only the target whose value actually moved travels with the bulk image');
  assert.deepEqual(hostCalls.map(call => call.type), ['pipeline/rebuild'],
    'a bulk image carries its gestures instead of sending them one at a time');
});

test('a history restore names the bound targets it means to move', async () => {
  const { context, hostCalls, port } = createNativePort();
  const historyStart = source.indexOf('  synchronizeHistoryState()');
  const historyEnd = source.indexOf('\n  synchronizeNativeAssetMembership', historyStart);
  assert.notEqual(historyStart, -1);
  vm.runInNewContext(`this.Manager = class {${source.slice(historyStart, historyEnd)}\n};`,
    context);
  const inactive = { id: 21, type: 'DCOffsetPlugin', enabled: true, parameters: { of: 0 } };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [],
    pipelineB: [inactive],
    nativePort: port,
    serializePipeline: pipeline => pipeline,
    seedRestoredAutomationBaseline() {},
    applyHostAutomationDeltas() {},
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {},
    unsupportedWarningShown: false
  });
  port.owner = manager;
  port.rememberAdoptedPlugin('B', inactive);
  inactive.parameters.of = -0.5;

  await manager.synchronizeHistoryState();

  const restore = hostCalls.find(call => call.type === 'pipeline/restoreHistory');
  assert.ok(restore, 'the history restore reaches the native side');
  assert.deepEqual(Array.from(restore.payload.automationEdits, edit => ({ ...edit })), [{
    pipeline: 'B',
    pluginId: 21,
    pluginType: 'DCOffsetPlugin',
    parameterKey: 'of',
    elementIndex: 0,
    normalized: 0.25,
    beginGesture: true,
    endGesture: true
  }], 'an undo names the restored target on the pipeline that actually holds it');
});

test('successful history restore applies its native authoritative snapshot', async () => {
  const historyStart = source.indexOf('  synchronizeHistoryState()');
  const historyEnd = source.indexOf('\n  synchronizeNativeAssetMembership', historyStart);
  assert.notEqual(historyStart, -1);
  assert.notEqual(historyEnd, -1);
  const context = {
    window: {
      __effetuneHostCall: async () => ({
        ok: true,
        automationDeltas: [{ normalized: 0.625 }]
      })
    }
  };
  vm.runInNewContext(
    `this.synchronizeHistoryState = ({${source.slice(historyStart, historyEnd)}})` +
      '.synchronizeHistoryState;', context);
  const applied = [];
  const manager = {
    pipelineA: [{ id: 17 }],
    pipelineB: null,
    currentPipeline: 'A',
    nativePort: {
      flushPluginUpdates: () => applied.push('flush'),
      invalidateSpectrumFrames() {},
      synchronizeSpectrumTaps() {},
      collectAutomationEdits: () => []
    },
    serializePipeline: pipeline => pipeline,
    seedRestoredAutomationBaseline: () => applied.push('seed'),
    applyHostAutomationDeltas: deltas => applied.push(...deltas.map(delta => delta.normalized)),
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {},
    unsupportedWarningShown: false
  };

  const result = await context.synchronizeHistoryState.call(manager);

  assert.equal(result.ok, true);
  assert.deepEqual(applied, ['flush', 'seed', 0.625],
    'a coalesced image reaches the native side before the restore that replaces it, ' +
    'and the restored UI image reseeds the baseline before the native snapshot overrides it');
});

// A restore the native side refuses -- the engine rebuild behind it failed, or
// the latency synchronization did, and the bootstrap turns an ok !== true answer
// into a throw -- never applied anything. Collecting the edits has already
// advanced the adopted baseline to the restored values, and the baseline is the
// only record of what the native side holds, so leaving it there is permanent:
// a later user edit back to a restored value is compared against a baseline
// that already carries it, read as agreement, and never emitted. Nothing
// afterwards can notice, and the editor, the DSP and the saved project stay
// apart for the rest of the session. The two other routes that publish a
// pipeline image return the baseline on failure; this one has to as well.
test('a refused history restore leaves the baseline on the value the native side holds',
  async () => {
    const { context, hostCalls, port } = createNativePort();
    const historyStart = source.indexOf('  synchronizeHistoryState()');
    const historyEnd = source.indexOf('\n  synchronizeNativeAssetMembership', historyStart);
    const findStart = source.indexOf('  findPipelinePlugin(pipeline, pluginId)');
    const findEnd = source.indexOf('\n  applyHostDiagnostics(', findStart);
    const applyStart = source.indexOf('  applyHostAutomationDelta(delta)');
    const applyEnd = source.indexOf('\n  async synchronizeNativeContext(', applyStart);
    assert.notEqual(historyStart, -1, 'synchronizeHistoryState is missing');
    assert.notEqual(findStart, -1, 'findPipelinePlugin is missing');
    assert.notEqual(applyStart, -1, 'applyHostAutomationDelta is missing');
    vm.runInNewContext(`this.Manager = class {${source.slice(historyStart, historyEnd)}\n` +
      `${source.slice(findStart, findEnd)}\n${source.slice(applyStart, applyEnd)}\n};`,
    context);

    const plugin = {
      id: 17,
      type: 'DCOffsetPlugin',
      name: 'DC Offset',
      enabled: true,
      parameters: { of: 0 },
      getParameters() { return { ...this.parameters }; },
      setParameters(next) { this.parameters = { ...next }; }
    };
    const manager = new context.Manager();
    Object.assign(manager, {
      currentPipeline: 'A',
      pipelineA: [plugin],
      pipelineB: null,
      hostAutomationApplyDepth: 0,
      nativePort: port,
      getCurrentPipeline() { return this.pipelineA; },
      serializePipeline: pipeline => pipeline,
      seedRestoredAutomationBaseline() {},
      applyHostAutomationDeltas() {},
      synchronizeNativeAssetMembership() {},
      scheduleLatencyService() {},
      unsupportedWarningShown: false
    });
    port.owner = manager;
    port.rememberAdoptedPlugin('A', plugin);
    const identity = 'A:17:DCOffsetPlugin:of:0';
    assert.equal(port.adoptedAutomationValues.get(identity), 0.5,
      'the native side and the editor start on the same value');

    context.window.__effetuneHostCall = async (type, payload) => {
      hostCalls.push({ type, payload });
      if (type === 'pipeline/restoreHistory') {
        throw new Error('Unable to prepare the master-bypass delay');
      }
      return { ok: true };
    };

    // Undo moves the knob in the editor and is then refused by the native side.
    plugin.parameters.of = 0.5;
    const refused = await manager.synchronizeHistoryState();

    assert.equal(refused.ok, false, 'the refusal is reported to the caller');
    assert.equal(port.adoptedAutomationValues.get(identity), 0.5,
      'the baseline stays on the value the native side still holds');
    assert.equal(plugin.parameters.of, 0,
      'and the editor is returned to it, exactly as a refused rebuild does');

    // The user now moves the knob to the value the refused undo asked for. It
    // differs from what the native side holds, so it has to be emitted.
    plugin.parameters.of = 0.5;
    void port.postMessage({ type: 'updatePlugin', plugin });
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.normalized), [0.75],
      'a later edit to the value the refused restore wanted still reaches the native side');
    assert.equal(port.adoptedAutomationValues.get(identity), 0.75,
      'and advances the baseline to it');
  });

test('undo of an unbound toggle does not automate an untouched enable state', async () => {
  const { context, hostCalls, port } = createNativePort();
  const historyStart = source.indexOf('  synchronizeHistoryState()');
  const historyEnd = source.indexOf('\n  synchronizeNativeAssetMembership', historyStart);
  const managerStart = source.indexOf('  seedRestoredAutomationBaseline()');
  const managerEnd = source.indexOf('\n  async synchronizeNativeContext(', managerStart);
  assert.notEqual(historyStart, -1);
  assert.notEqual(managerStart, -1);
  vm.runInNewContext(`this.Manager = class {${source.slice(historyStart, historyEnd)}\n` +
    `${source.slice(managerStart, managerEnd)}\n};`, context);
  const plugin = {
    id: 17,
    type: 'DCOffsetPlugin',
    name: 'DC Offset',
    enabled: true,
    parameters: { of: 0 },
    getParameters() { return { ...this.parameters }; },
    setParameters(next) { this.parameters = { ...next }; },
    setEnabled(enabled) { this.enabled = enabled; }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: null,
    hostAutomationApplyDepth: 0,
    nativePort: port,
    audioContext: { sampleRate: 48000 },
    getCurrentPipeline() { return this.pipelineA; },
    serializePipeline: pipeline => pipeline,
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {},
    unsupportedWarningShown: false
  });
  port.owner = manager;

  // The user turned the effect off while the host refused a lane, so the sent
  // value became the adopted baseline without any automation slot behind it.
  port.rememberAdoptedPlugin('A', plugin);
  plugin.enabled = false;
  port.adoptedAutomationValues.set('A:17:DCOffsetPlugin:__enabled:0', 0);

  // Undo recreates the plug-in with its id preserved and the toggle back on.
  plugin.enabled = true;
  await manager.synchronizeHistoryState();

  plugin.parameters.of = 0.5;
  await port.postMessage({ type: 'updatePlugin', plugin });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.parameterKey), ['of'],
    'only the knob the user actually moved claims an automation slot after undo');
});

test('a restored baseline resolves parameters at the change-detection rate', async () => {
  const { context, hostCalls, port } = createNativePort();
  const managerStart = source.indexOf('  seedRestoredAutomationBaseline()');
  const managerEnd = source.indexOf('\n  async synchronizeNativeContext(', managerStart);
  vm.runInNewContext(`this.Manager = class {${source.slice(managerStart, managerEnd)}\n};` +
    `this.rebuildPipeline = ({${source.slice(rebuildStart, rebuildEnd)}}).rebuildPipeline;`,
  context);
  const descriptor = context.DSP_AUTOMATION_CATALOG.RoomEqPlugin
    .find(candidate => candidate.key === 'dy');
  assert.ok(descriptor, 'the sample-rate derived channel delay is an automation target');
  // Mirrors RoomEqPlugin: dy is derived from the resolved rate, and only an
  // explicit commit adopts a new one.
  const plugin = {
    id: 31,
    type: 'RoomEqPlugin',
    name: 'Room EQ',
    enabled: true,
    delayMs: 10,
    gn: 0,
    _sampleRate: 96000,
    getParameters(options = {}) {
      const sampleRate = Number.isFinite(options.sampleRate) && options.sampleRate > 0
        ? options.sampleRate
        : this._sampleRate;
      if (options.commitSampleRate) this._sampleRate = sampleRate;
      return { dy: Math.round(this.delayMs * sampleRate / 1000), gn: this.gn };
    },
    getWorkletPluginData(parameters) {
      return { id: this.id, type: this.type, enabled: this.enabled, parameters };
    },
    setParameters() {},
    setEnabled(enabled) { this.enabled = enabled; }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: null,
    hostAutomationApplyDepth: 0,
    nativePort: port,
    audioContext: { sampleRate: 48000 },
    preserveReadyNativePipelineDuringStartup: true,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {},
    dispatchEvent() {}
  });
  port.owner = manager;

  // Editor restore seeds the baseline, then the first full publish resolves and
  // commits the engine rate.
  await context.rebuildPipeline.call(manager);
  context.window.app.initialized = true;
  await context.rebuildPipeline.call(manager);
  await new Promise(resolve => setTimeout(resolve, 0));

  // The user now moves one unrelated control.
  plugin.gn = 3;
  await port.postMessage({
    type: 'updatePlugin',
    plugin: plugin.getWorkletPluginData(plugin.getParameters())
  });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.parameterKey), ['gn'],
    'a rate-derived field seeded at the engine rate never becomes a gesture of its own');
});

test('a sample rate change reseeds the baseline for rate-derived targets', async () => {
  const { context, hostCalls, port } = createNativePort();
  const managerStart = source.indexOf('  seedRestoredAutomationBaseline()');
  const managerEnd = source.indexOf('\n  async synchronizeNativeContext(', managerStart);
  const syncStart = source.indexOf('  async synchronizeNativeContext(');
  const syncEnd = source.indexOf('\n  scheduleLatencyService()', syncStart);
  assert.notEqual(syncStart, -1, 'AudioManager.synchronizeNativeContext is missing');
  assert.notEqual(syncEnd, -1, 'AudioManager.synchronizeNativeContext boundary is missing');
  vm.runInNewContext(`this.Manager = class {${source.slice(managerStart, managerEnd)}\n` +
    `${source.slice(rebuildStart, rebuildEnd)}\n` +
    `${source.slice(syncStart, syncEnd)}\n${readinessMethod}\n};`, context);
  const descriptor = context.DSP_AUTOMATION_CATALOG.RoomEqPlugin
    .find(candidate => candidate.key === 'dy');
  assert.ok(descriptor, 'the sample-rate derived channel delay is an automation target');
  // Mirrors RoomEqPlugin: dy is a sample count derived from the resolved rate,
  // and only an explicit commit adopts a new one.
  const plugin = {
    id: 31,
    type: 'RoomEqPlugin',
    name: 'Room EQ',
    enabled: true,
    delayMs: 10,
    gn: 0,
    _sampleRate: 96000,
    _outputChannelCount: 2,
    getParameters(options = {}) {
      const sampleRate = Number.isFinite(options.sampleRate) && options.sampleRate > 0
        ? options.sampleRate
        : this._sampleRate;
      const outputChannelCount = Number.isInteger(options.outputChannelCount)
        ? options.outputChannelCount
        : this._outputChannelCount;
      if (options.commitSampleRate) {
        this._sampleRate = sampleRate;
        this._outputChannelCount = outputChannelCount;
      }
      return {
        dy: Math.round(this.delayMs * sampleRate / 1000),
        gn: this.gn,
        outputChannelCount
      };
    },
    getWorkletPluginData(parameters) {
      return { id: this.id, type: this.type, enabled: this.enabled, parameters };
    },
    setParameters() {},
    setEnabled(enabled) { this.enabled = enabled; }
  };
  const manager = new context.Manager();
  Object.assign(manager, {
    currentPipeline: 'A',
    pipelineA: [plugin],
    pipelineB: null,
    hostAutomationApplyDepth: 0,
    nativePort: port,
    nativeContextGeneration: 1,
    nativeContextSync: null,
    audioContext: { sampleRate: 96000, destination: { channelCount: 2, maxChannelCount: 2 } },
    preserveReadyNativePipelineDuringStartup: false,
    getCurrentPipeline() { return this.pipelineA; },
    synchronizeNativeAssetMembership() {},
    scheduleLatencyService() {},
    dispatchEvent() {}
  });
  port.owner = manager;
  context.window.app.initialized = true;

  await manager.rebuildPipeline();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(port.adoptedAutomationValues.get('A:31:RoomEqPlugin:dy:0'),
    context.normalizeDSPAutomationValue(descriptor,
      context.unpackDSPAutomationValue(descriptor, 960)),
    'the first publish seeds the delay resolved at the original engine rate');

  // The host switches the engine to 48 kHz and eight channels. The derived sample
  // count is halved and the channel-aware design is committed at the new width.
  await manager.synchronizeNativeContext({
    engineSampleRate: 48000, channels: 8, contextGeneration: 2
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(plugin._sampleRate, 48000, 'the rebuild committed the new engine rate');
  assert.equal(plugin._outputChannelCount, 8,
    'the rebuild committed the new engine output width');
  assert.equal(manager.outputChannelCount, 8,
    'the adapter exposes a host channel change to newly constructed plug-ins');

  const rebuilds = hostCalls.filter(call => call.type === 'pipeline/rebuild');
  assert.equal(rebuilds.length, 2, 'the rate change republishes the pipeline');
  assert.deepEqual(Array.from(rebuilds[1].payload.automationEdits,
    edit => edit.parameterKey), [],
  'a rate change only re-expresses values the user never touched, so it names no ' +
    'gesture and forces nothing into a bound slot');

  // The user now moves one unrelated control.
  plugin.gn = 3;
  await port.postMessage({
    type: 'updatePlugin',
    plugin: plugin.getWorkletPluginData(plugin.getParameters())
  });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(automationEditPayloads(hostCalls).map(edit => edit.parameterKey), ['gn'],
    'a target recomputed by the rate change never claims an automation slot');
});

test('a refused context rebuild stays incomplete and can be retried explicitly', async () => {
  const fixture = createNativePort();
  const { context, port } = fixture;
  const syncStart = source.indexOf('  async synchronizeNativeContext(');
  const syncEnd = source.indexOf('\n  scheduleLatencyService()', syncStart);
  vm.runInNewContext(`this.ContextManager = class {\n` +
    `${source.slice(syncStart, syncEnd)}\n` +
    `${source.slice(rebuildStart, rebuildEnd)}\n${readinessMethod}\n};`, context);
  const manager = port.owner;
  const errors = [];
  const events = [];
  Object.assign(manager, {
    nativePort: port,
    nativeNode: fixture.node,
    nativeContextGeneration: 1,
    nativeContextSync: null,
    audioContext: { sampleRate: 96000, destination: { channelCount: 2, maxChannelCount: 2 } },
    _dspCapabilitiesByNode: new Map(),
    preserveReadyNativePipelineDuringStartup: false,
    seedRestoredAutomationBaseline() {},
    dispatchEvent(type, event) { events.push({ type, event }); },
    rebuildPipeline: context.ContextManager.prototype.rebuildPipeline,
    synchronizeNativeContext: context.ContextManager.prototype.synchronizeNativeContext,
    applyNativeReadiness: context.ContextManager.prototype.applyNativeReadiness
  });
  context.console = { error() {} };
  context.window.uiManager = { setError(message) { errors.push(message); } };
  context.window.app.initialized = true;
  let info = { engineSampleRate: 48000, channels: 8, contextGeneration: 2, dspReady: true };
  let rebuilds = 0;
  context.window.__effetuneHostCall = async type => {
    if (type !== 'pipeline/rebuild') return info;
    if (++rebuilds === 1) throw new Error('internal native rebuild diagnostic');
    return { ok: true };
  };

  await assert.rejects(manager.synchronizeNativeContext(info), /Retry|reopen/);
  assert.equal(manager.nativeContextGeneration, 1, 'a refused image is never acknowledged');
  assert.equal(manager.nativeContextSync, null, 'the failed request releases its in-flight guard');
  assert.equal(errors.length, 1, 'the failure is visible to the user');
  assert.ok(!errors[0].includes('internal native'), 'native details stay in the developer log');
  assert.equal(events.filter(event => event.type === 'dspReady').length, 0);

  const poll = installSpectrumPolling(fixture);
  await poll();
  await poll();
  assert.equal(rebuilds, 1, 'telemetry never repeatedly rebuilds a refused image');

  await manager.synchronizeNativeContext(info);
  assert.equal(rebuilds, 2, 'an explicit retry republishes the same context generation');
  assert.equal(manager.nativeContextGeneration, 2);
  assert.equal(manager.audioContext.sampleRate, 48000);
  assert.equal(manager.outputChannelCount, 8);
  assert.equal(events.filter(event => event.type === 'dspReady').length, 1);

  info = { engineSampleRate: 96000, channels: 2, contextGeneration: 3, dspReady: true };
  await poll();
  await manager.nativeContextSync;
  assert.equal(rebuilds, 3, 'a subsequent host context still synchronizes automatically');
  assert.equal(manager.nativeContextGeneration, 3);
});

function preparedIrResult({ frames = 4, channels = 1, sampleRate = 48000,
  topology = channels === 1 ? 1 : 2, paths = [] } = {}) {
  const payload = new ArrayBuffer(32 + paths.length * 12 + channels * frames * 4);
  const header = new DataView(payload);
  header.setUint32(0, 0x31415445, true);
  header.setUint32(4, channels, true);
  header.setUint32(8, frames, true);
  header.setUint32(12, sampleRate, true);
  header.setUint32(16, topology, true);
  const sampleFrames = new Uint32Array([0, frames - 1]);
  const edcDb = new Float32Array([0, -60]);
  const envelope = new Float32Array([1, 0]);
  return {
    channels: Array.from({ length: channels }, () => new Float32Array(frames)),
    sampleRate,
    frames,
    topology,
    payload,
    asset: {
      formatTag: 1,
      channels,
      frames,
      sampleRate,
      topology,
      pathCount: paths.length,
      inputCount: new Set(paths.map(path => path.inputSlot)).size
    },
    analysis: {
      frames,
      sampleFrames,
      envelope,
      edcDb,
      rt60Seconds: 0.5,
      peakDb: 0,
      l1GainUpperBound: 2,
      l1GainUpperBoundDb: 20 * Math.log10(2),
      original: { frames, sampleFrames, envelope, edcDb, rt60Seconds: 0.5, peakDb: 0 },
      onsetFrame: 0,
      leadingSilenceFrames: 0,
      cutFrame: frames,
      sourceStartFrame: 0,
      truncated: false,
      initialNormalizationGains: new Float32Array([1]),
      finalNormalizationGains: new Float32Array([1])
    }
  };
}

test('preserved startup asset clears acknowledge without reaching the native host', async () => {
  const { hostCalls, port } = createNativePort();
  const events = [];
  port.addEventListener('message', event => events.push(event.data));

  port.postMessage({
    type: 'clearPluginAsset',
    pluginId: 17,
    slot: 0,
    operationRevision: 41,
    replayEpoch: 3
  });
  await new Promise(resolve => queueMicrotask(resolve));

  assert.deepEqual(JSON.parse(JSON.stringify(events)), [{
    type: 'assetState',
    pluginId: 17,
    slot: 0,
    state: 0,
    operationRevision: 41,
    replayEpoch: 3
  }]);
  assert.deepEqual(hostCalls, []);
});

test('a restored asset set advances after the preserved startup clear', async () => {
  const { context, hostCalls, node } = createNativePort();
  vm.runInContext(
    `${pluginBaseSource}\nthis.PluginBase = PluginBase;\n` +
      'this.plugin = new (class extends PluginBase {}); this.plugin.id = 17;',
    vm.createContext(context)
  );

  vm.runInContext(`
    this.plugin.clearWasmAsset(0);
    const payload = new ArrayBuffer(32);
    new DataView(payload).setUint32(0, 0x31415445, true);
    this.plugin.setWasmAsset(0, { payload, footprintBytes: 32 });
  `, context);
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(hostCalls.map(call => call.type), [
    'pipeline/assetBegin',
    'pipeline/assetChunk',
    'pipeline/assetCommit'
  ]);
  assert.equal(context.plugin._wasmAssetDeliveries.has(node), false);
});

test('a preserved startup rebuild registers native asset membership', async () => {
  const window = { app: { initialized: false }, pipeline: null };
  const context = { window };
  vm.runInNewContext(
    `this.rebuildPipeline = ({${source.slice(rebuildStart, rebuildEnd)}}).rebuildPipeline;`,
    context
  );
  const calls = [];
  const pipeline = [{ id: 17 }];
  const manager = {
    preserveReadyNativePipelineDuringStartup: true,
    getCurrentPipeline: () => pipeline,
    seedRestoredAutomationBaseline() {},
    synchronizeNativeAssetMembership: () => calls.push('membership'),
    dispatchEvent: type => calls.push(type)
  };

  assert.equal(await context.rebuildPipeline.call(manager), '');
  assert.equal(manager.pipeline, pipeline);
  assert.equal(window.pipeline, pipeline);
  assert.deepEqual(calls, ['membership', 'audioGraphRebuilt']);
});

test('an early startup rebuild registers asset targets only after host setup', async () => {
  const { context, port } = createNativePort();
  const hostCall = context.window.__effetuneHostCall;
  let dspReady = false;
  let memberships = 0;
  port.owner.synchronizeNativeAssetMembership = () => { memberships++; };
  const packingFormat = { sampleRate: 44100, channels: 2 };
  context.window.__effetuneHostCall = async (type, payload) => {
    assert.equal(type, 'pipeline/rebuild');
    assert.deepEqual(payload.packingFormat, packingFormat);
    return { ok: true, dspReady };
  };
  try {
    // Startup can send the saved image more than once before the host is set up.
    const rebuild = () => port.postMessage({ type: 'updatePlugins', plugins: [], packingFormat });
    await rebuild();
    await rebuild();
    assert.equal(memberships, 0);
    dspReady = true;
    await rebuild();
    assert.equal(memberships, 1);
  } finally {
    context.window.__effetuneHostCall = hostCall;
    port.close();
  }
});

const hostAutomationStart = source.indexOf('  applyHostAutomationDeltas(');
const hostAutomationMethods = source.slice(hostAutomationStart,
  source.indexOf('\n  async synchronizeNativeContext(', hostAutomationStart));

test('multiband automation updates selected bands without recalculating crossovers', async () => {
  const { context, port } = createNativePort();
  context.document.querySelector = () => null;
  context.document.getElementById = () => null;
  const controls = await readFile(
    path.join(projectRoot, 'external/effetune/plugins/multiband-dynamics-controls.js'), 'utf8');
  const multiband = await readFile(
    path.join(projectRoot, 'external/effetune/plugins/dynamics/multiband_compressor.js'), 'utf8');
  vm.runInNewContext(`${pluginBaseSource}\n${controls}\n${multiband}
    this.plugin = new MultibandCompressorPlugin();
    this.Manager = class { ${hostAutomationMethods} };`, context);
  const { plugin } = context;
  plugin.id = 41;
  const before = plugin.bands.map(band => ({ ...band }));
  let crossoverUpdates = 0;
  plugin._normalizeCrossoverFrequencies = () => { crossoverUpdates += 1; };
  const manager = Object.assign(new context.Manager(), {
    pipelineA: [plugin], nativePort: port, hostAutomationApplyDepth: 0
  });
  manager.applyHostAutomationDeltas([
    { pipeline: 'A', pluginId: 41, pluginType: 'MultibandCompressorPlugin',
      parameterKey: 't', elementIndex: 0, normalized: 0.5 },
    { pipeline: 'A', pluginId: 41, pluginType: 'MultibandCompressorPlugin',
      parameterKey: 't', elementIndex: 2, normalized: 0.75 }
  ]);

  before[0].t = -30;
  before[2].t = -15;
  assert.deepEqual(plugin.bands.map(band => ({ ...band })), before);
  assert.equal(crossoverUpdates, 0);
  port.close();
  plugin.cleanup();
});

test('a recreated IR Reverb reaches ready during host wet-level automation', async () => {
  const irId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const entry = { irId, fileLabel: 'Room.wav', composition: 'single', channels: 1 };
  const { context, hostCalls, node, port } = createNativePort();
  context.window.irLibraryService = {
    get(id) { return id === irId ? entry : null; },
    async resolveDecodedPcm() {
      return { channels: [new Float32Array([1, 0, 0, 0])], sampleRate: 48000 };
    },
    store: { async updateAnalysis() {} }
  };
  let preparations = 0;
  let signalPreparation;
  const preparationStarted = new Promise(resolve => { signalPreparation = resolve; });
  let releasePreparation;
  const preparationGate = new Promise(resolve => { releasePreparation = resolve; });
  const workerClient = {
    async prepare(request) {
      preparations += 1;
      signalPreparation();
      await preparationGate;
      return preparedIrResult({
        frames: request.channels[0].length,
        channels: request.channels.length,
        sampleRate: request.sampleRate,
        topology: request.options.topology,
        paths: request.options.paths
      });
    },
    async emit(request) {
      return preparedIrResult({
        frames: Math.min(request.channels[0].length, request.options.maxFrames),
        channels: request.options.assetChannels,
        sampleRate: request.sampleRate,
        topology: request.options.topology,
        paths: request.options.paths
      });
    },
    close() {}
  };
  context.window.irReverbRuntime = {
    ...irContract,
    createIrPreparationWorkerClient: () => workerClient
  };

  vm.runInContext(
    `${pluginBaseSource}\n${irReverbSource}\n` +
      'this.plugin = new IRReverbPlugin(); this.plugin.id = 17;',
    vm.createContext(context)
  );
  context.plugin.setSerializedParameters({ ir: irId, cr: 'full' });
  const startupMembership = new Map();
  context.plugin.setWasmAssetTargetResolver(plugin =>
    startupMembership.get(plugin.id) === plugin ? [node] : []);
  vm.runInContext(`this.Manager = class {
    ${source.slice(rebuildStart, rebuildEnd)}
    ${hostAutomationMethods}
  };`, context);
  const manager = Object.assign(new context.Manager(), {
    preserveReadyNativePipelineDuringStartup: true,
    currentPipeline: 'A',
    pipelineA: [context.plugin],
    nativePort: port,
    hostAutomationApplyDepth: 0,
    getCurrentPipeline: () => [context.plugin],
    seedRestoredAutomationBaseline() {},
    synchronizeNativeAssetMembership() {
      startupMembership.set(context.plugin.id, context.plugin);
    },
    dispatchEvent() {}
  });
  await manager.rebuildPipeline();
  await preparationStarted;
  for (const normalized of [0.6, 0.65, 0.7, 0.75]) {
    manager.applyHostAutomationDelta({
      pipeline: 'A', pluginId: 17, pluginType: 'IRReverbPlugin',
      parameterKey: 'dw', elementIndex: 0, normalized
    });
  }
  releasePreparation();
  assert.equal(await context.plugin._assetResolutionPromise, true);
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(preparations, 1, 'wet-level automation must not restart IR preparation');
  assert.equal(context.plugin.dw, -15, 'the final wet-level automation value must reach the editor');
  assert.equal(context.plugin._statusMessage, 'Room.wav is in use.');
  assert.deepEqual(hostCalls.map(call => call.type), [
    'pipeline/assetBegin',
    'pipeline/assetChunk',
    'pipeline/assetCommit'
  ]);
  context.plugin.cleanup();
});

test('SoundFont restores without a panel and output gain automation preserves a bank selection', async () => {
  const { context, hostCalls, node, port } = createNativePort();
  const sf = 'a'.repeat(24);
  const nextSf = 'b'.repeat(24);
  const preparations = [];
  const sfz = await readFile(path.join(projectRoot, 'external/effetune/plugins/sfz-instrument.js'), 'utf8');
  const soundFont = await readFile(path.join(projectRoot, 'external/effetune/plugins/others/soundfont_player.js'), 'utf8');
  const payload = new ArrayBuffer(104);
  const header = new DataView(payload);
  header.setUint32(0, 0x31415445, true);
  header.setUint32(32, 0x53465a, true);
  header.setUint32(36, SF2_TABLE_VERSION, true);
  header.setUint32(88, 2, true);
  context.window.sfzLibraryService = {
    async list() { return []; },
    async prepare(id) {
      preparations.push(id);
      return { format: 'sf2', name: 'Test bank', descriptor: { payload, footprintBytes: 4096,
        async sampleProviderFactory({ publish }) {
          return { samples: [{ sample: 0, frames: 1, channels: 1 }], close() {},
            requestPages: () => publish({ sample: 0, pageIndex: 0, frames: 1, channels: 1, pcm: new Float32Array([0.5]) }) };
        }
      } };
    }
  };
  vm.runInNewContext(`${pluginBaseSource}\n${sfz}\n${soundFont}
    this.plugin = new SoundFontPlayerPlugin();
    this.Manager = class { ${hostAutomationMethods} };`, context);
  const { plugin } = context;
  plugin.id = 23;
  port.owner.nativeNode = node;
  port.owner.pipelineA = [plugin];
  plugin.setSerializedParameters({ id: 23, en: true, sf });
  plugin.setWasmAssetTargetResolver(() => [node]);
  await plugin._pending;
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all(port.assetOperations.values());
  assert.deepEqual(hostCalls.map(call => call.type).filter(type => type.startsWith('pipeline/asset')), ['pipeline/assetBegin', 'pipeline/assetChunk',
    'pipeline/assetPage', 'pipeline/assetCommit']);
  assert.equal(plugin._wasmAssetStates.get(0) & 255, 3);

  const manager = Object.assign(new context.Manager(), {
    pipelineA: [plugin], nativePort: port, hostAutomationApplyDepth: 0
  });
  await plugin._selectBank(async () => {
    manager.applyHostAutomationDelta({
      pipeline: 'A', pluginId: 23, pluginType: 'SoundFontPlayerPlugin',
      parameterKey: 'og', elementIndex: 0, normalized: 0.5
    });
    return { id: nextSf, name: 'Replacement bank' };
  });
  await Promise.all(port.assetOperations.values());
  assert.equal(plugin.og, -24);
  assert.equal(plugin.sf, nextSf, 'gain automation must not supersede an in-progress bank selection');
  assert.deepEqual(preparations, [sf, nextSf]);
  assert.equal(plugin._wasmAssetStates.get(0) & 255, 3);
  port.close();
  plugin.cleanup();
});
