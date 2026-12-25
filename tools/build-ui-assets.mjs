import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, '..');
const productName = 'EffeTune Mixwright';
const vstTourLocales = {
  en: {
    'tour.step.welcome.body': 'Take a short tour to learn how to process audio from your DAW, add effects, and adjust your sound.',
    'tour.step.sound.body': 'Insert Mixwright on a track or bus in your DAW, then start playback or enable input monitoring. The DAW supplies the audio.',
    'tour.step.views.title': 'Explore the sound',
    'tour.step.views.body': 'Visualizer displays the native pipeline output. Use Effect Pipeline to return to your effects.',
    'tour.step.settings.body': 'Open Settings for Configuration (language, theme, startup view, and controllers) and Backup / Restore.',
    'tour.step.help.body': 'Open Settings and choose Help to read the guide. Each effect also has a ? button. Choose Take the tour in Settings to see this tour again.'
  },
  ja: {
    'tour.step.welcome.body': 'DAWの音声を処理し、エフェクトを追加して音を調整する方法を紹介します。',
    'tour.step.sound.body': 'DAWのトラックやバスにMixwrightを挿入し、再生または入力モニターを開始してください。音声はDAWから供給されます。',
    'tour.step.views.title': '音を見てみよう',
    'tour.step.views.body': 'Visualizerでネイティブパイプラインの出力を表示できます。エフェクト編集に戻るにはEffect Pipelineを使います。',
    'tour.step.settings.body': '設定からConfiguration（言語、テーマ、起動画面、コントローラー）やバックアップ／復元を開けます。',
    'tour.step.help.body': '設定のHelpからガイドを開けます。各エフェクトの?ボタンでも説明を読めます。設定のツアー項目から、このツアーを再度開けます。'
  }
};
// Preserve Mixwright's existing translations for labels the standalone UI now leaves in English.
const effectLabelKeys = [
  'ui.effectsAvailable', 'ui.effectsFound', 'ui.pipelineLatency', 'ui.pipelineCpuUsage', 'ui.dragPluginsHere'
];
const effectLabelLocales = {
  ar: [
    '{count} تأثيرات متاحة', '{count} تأثيرات تم العثور عليها',
    'إجمالي التأخير: {samples} عينة', 'CPU: المتوسط {average}%', 'اسحب التأثيرات هنا لبناء سلسلة تأثيرات'
  ],
  en: [
    '{count} effects available', '{count} effects found',
    'Total Delay: {samples} samples', 'CPU: Avg {average}%', 'Drag effects here to build your effect pipeline'
  ],
  es: [
    '{count} efectos disponibles', '{count} efectos encontrados',
    'Retardo total: {samples} muestras', 'CPU: prom. {average}%', 'Arrastra efectos aquí para crear tu cadena de efectos'
  ],
  fr: [
    '{count} effets disponibles', '{count} effets trouvés',
    'Délai total : {samples} échantillons', 'CPU : moy. {average}%',
    "Faites glisser les effets ici pour créer votre chaîne d'effets"
  ],
  hi: [
    '{count} प्रभाव उपलब्ध', '{count} प्रभाव मिले',
    'कुल विलंब: {samples} सैंपल', 'CPU: औसत {average}%', 'अपनी प्रभाव पाइपलाइन बनाने के लिए प्रभावों को यहां खींचें'
  ],
  ja: [
    '{count}種類のエフェクトが利用可能', '{count}種類のエフェクトが見つかりました',
    '総遅延: {samples} サンプル', 'CPU: 平均 {average}%', 'エフェクトをここにドラッグしてエフェクトパイプラインを構築'
  ],
  ko: [
    '{count}개의 효과 사용 가능', '{count}개의 효과 검색됨',
    '총 지연: {samples} 샘플', 'CPU: 평균 {average}%', '효과 파이프라인을 구축하려면 여기로 효과를 끌어다 놓으세요'
  ],
  pt: [
    '{count} efeitos disponíveis', '{count} efeitos encontrados',
    'Atraso total: {samples} amostras', 'CPU: méd. {average}%', 'Arraste efeitos aqui para montar sua cadeia de efeitos'
  ],
  ru: [
    '{count} доступных эффектов', '{count} эффектов найдено',
    'Общая задержка: {samples} отсчётов', 'CPU: сред. {average}%',
    'Перетащите эффекты сюда, чтобы создать свой конвейер эффектов'
  ],
  zh: [
    '{count} 个效果可用', '找到 {count} 个效果',
    '总延迟：{samples} 个采样', 'CPU：平均 {average}%', '将效果拖到此处以构建效果管道'
  ]
};
const roomReverbRestoreHint = 'In Settings > Backup / Restore, restore an EffeTune preset with its impulse response, then load the preset.';
const vstLocaleAdditions = {
  en: {
    'diagnostics.mixwrightCollectFailed': 'Diagnostic information could not be collected. Close this dialog and try again.',
    'roomTuningReverb.mixwrightRestore': roomReverbRestoreHint,
    'roomEq.action.import': 'Import\u2026',
    'roomEq.import.corrected':
      'Export the original measurement from the desktop app and try again.',
    'roomEq.delete.title': 'Delete imported measurement',
    'roomEq.delete.confirm':
      'Delete imported measurement \u201c{name}\u201d? This cannot be undone.',
    'roomEq.delete.error': 'The imported measurement could not be deleted.'
  },
  ja: {
    'diagnostics.mixwrightCollectFailed': '診断情報を収集できませんでした。この画面を閉じて、もう一度お試しください。',
    'roomTuningReverb.mixwrightRestore': '設定の「バックアップ／復元」でEffeTuneのプリセットとインパルス応答を復元し、プリセットを読み込んでください。',
    'roomEq.action.import': '測定をインポート\u2026',
    'roomEq.import.corrected':
      '補正前の測定が必要です。デスクトップアプリで元の測定をエクスポートしてから、もう一度お試しください。',
    'roomEq.delete.title': 'インポートした測定を削除',
    'roomEq.delete.confirm':
      'インポートした測定「{name}」を削除しますか？この操作は元に戻せません。',
    'roomEq.delete.error': 'インポートした測定を削除できませんでした。'
  }
};

function applyProductBranding(sourceText) {
  return sourceText
    .replaceAll('Frieve EffeTune', productName)
    .replace(/EffeTune(?! Mixwright)/g, productName);
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

async function readText(file) {
  return (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
}

const source = path.resolve(argument('--source') || path.join(projectRoot, 'external', 'effetune'));
const output = path.resolve(argument('--out') || path.join(projectRoot, 'build', 'webview-assets'));
const outputRelative = path.relative(projectRoot, output);
if (!outputRelative || outputRelative.startsWith('..') || path.isAbsolute(outputRelative)) {
  throw new Error(`Refusing to replace an asset directory outside the project: ${output}`);
}
const sourceRelative = path.relative(source, output);
const outputToSource = path.relative(output, source);
if (!sourceRelative || (!sourceRelative.startsWith('..') && !path.isAbsolute(sourceRelative)) ||
    (!outputToSource.startsWith('..') && !path.isAbsolute(outputToSource))) {
  throw new Error(`Unexpected EffeTune source directory: ${source}`);
}
// Validate the explicit source before replacing any generated output. Local
// upstream previews use the same generator as the pinned shipping submodule.
await readFile(path.join(source, 'dsp', 'CMakeLists.txt'), 'utf8');
await readFile(path.join(source, 'effetune.html'), 'utf8');

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

for (const entry of ['js', 'plugins', 'presets', 'images', 'css']) {
  await cp(path.join(source, entry), path.join(output, entry), { recursive: true });
}
// Live Audio Send/Receive require the standalone desktop network transport.
const pluginListPath = path.join(output, 'plugins', 'plugins.txt');
const pluginList = await readText(pluginListPath);
await writeFile(pluginListPath, pluginList.replace(/^control\/network_(?:send|receive):[^\n]*\n/gm, ''), 'utf8');

// Shared modal/controller styling lives in the upstream library stylesheet.
for (const entry of ['effetune-mobile.css', 'pipeline-analyzer.css', 'effetune-network-music.css']) {
  await rm(path.join(output, 'css', entry), { force: true });
}
await cp(path.join(projectRoot, 'ui-shim', 'vst-bootstrap.js'),
         path.join(output, 'vst-bootstrap.js'));
await cp(path.join(projectRoot, 'ui-shim', 'vst-audio-manager.js'),
         path.join(output, 'vst-audio-manager.js'));
await cp(path.join(projectRoot, 'ui-shim', 'vst-space-key.js'),
         path.join(output, 'vst-space-key.js'));
await mkdir(path.join(output, 'features', 'measurement'), { recursive: true });
// Let the receiving effect check the decoded export before it is stored.
const measurementStorage = await readText(path.join(source, 'features', 'measurement', 'dataStorage.js'));
const measurementImport = '    async importMeasurementFromJSON(jsonString) {';
const decodedMeasurement = '        data = withImportedSpeakerModel(data);';
if (measurementStorage.split(measurementImport).length !== 2 ||
    measurementStorage.split(decodedMeasurement).length !== 2) {
  throw new Error('Unable to locate the upstream measurement import validation');
}
await writeFile(path.join(output, 'features', 'measurement', 'dataStorage.js'), measurementStorage
  .replace(measurementImport, '    async importMeasurementFromJSON(jsonString, validateMeasurement) {')
  .replace(decodedMeasurement, `${decodedMeasurement}\n        validateMeasurement?.(data);`), 'utf8');
for (const entry of ['measurement-model.js', 'speaker-distortion-chart.js', 'speaker-distortion-figures.js']) {
  await cp(path.join(source, 'features', 'measurement', entry), path.join(output, 'features', 'measurement', entry));
}
await mkdir(path.join(output, 'features', 'measurement', 'audio-utils'), { recursive: true });
for (const entry of ['channel-selection.js', 'output-routing.js']) {
  await cp(path.join(source, 'features', 'measurement', 'audio-utils', entry),
           path.join(output, 'features', 'measurement', 'audio-utils', entry));
}
await cp(path.join(projectRoot, 'THIRD-PARTY-NOTICES.txt'),
         path.join(output, 'THIRD-PARTY-NOTICES.txt'));

let html = await readText(path.join(source, 'effetune.html'));
const upstreamDocumentTitle = '<title>EffeTune</title>';
const upstreamHeaderTitle = '<h1>Frieve EffeTune<img';
const upstreamFooterTitle = 'EffeTune version <span id="app-version"></span>';
const upstreamIconAlt = 'alt="EffeTune Icon"';
const standaloneModulePreloads = /\n    <!-- Module preloads generated by npm run assets:web from the static import graph of js\/app\.js\. -->\n[\s\S]*?    <!-- End of generated module preloads\. -->\n/;
if (!html.includes(upstreamDocumentTitle) || !html.includes(upstreamHeaderTitle) ||
    !html.includes(upstreamFooterTitle) || !html.includes(upstreamIconAlt)) {
  throw new Error('Unable to locate the upstream EffeTune branding');
}
html = applyProductBranding(html)
  .replace(standaloneModulePreloads, '\n')
  .replace(/\s*<link rel="stylesheet" href="css\/effetune-mobile\.css">/g, '')
  .replace('</head>', '    <link rel="stylesheet" href="css/effetune-library.css">\n</head>')
  .replace(/\s*<link rel="manifest" href="manifest\.json">/g, '')
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'self' blob: data:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; connect-src 'self' blob: https://raw.githubusercontent.com/jaakkopasanen/AutoEq/; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' blob:;">`)
  .replace(/\s*<script>\s*\(function\(\) \{\s*var measurementId =[\s\S]*?<\/script>/, '')
  .replace(/\s*<script>\s*\/\/ Apply the Web startup view preference[\s\S]*?<\/script>/, '')
  .replace(/\s*<button class="pipeline-menu-item" id="doubleBlindTestButton"[^>]*>[\s\S]*?<\/button>/, '')
  .replace(/\s*<button\b[^>]*\bid="browserButton"[^>]*>[\s\S]*?<\/button>/, '')
  .replace(/\s*<button\b[^>]*\bid="roomTuningSettingsButton"[^>]*>[\s\S]*?<\/button>/, '')
  .replace(/\s*<button class="header-button pipeline-analyzer-button" id="pipelineAnalyzerButton"[\s\S]*?<\/button>/, '')
  .replace(/\s*<aside class="pipeline-analyzer-panel" id="pipelineAnalyzerPanel" hidden><\/aside>/, '')
  .replace(/\s*<script src="js\/vendor\/jsmediatags-3\.9\.5\.min\.js"><\/script>/g, '')
  .replace('</head>', '    <script src="vst-bootstrap.js"></script>\n</head>');
await writeFile(path.join(output, 'effetune.html'), html, 'utf8');
const backupDialogPath = path.join(output, 'js', 'user-data-backup', 'dialog.js');
let backupDialog = await readText(backupDialogPath);
const backupDownload = '        downloadable(output.blob, output.fileName);';
if (backupDialog.split(backupDownload).length - 1 !== 1) {
  throw new Error('Unable to locate the upstream backup download');
}
backupDialog = backupDialog.replace(backupDownload,
  '        await window.__effetuneExportBackup(output.blob, output.fileName, controller.signal);');
await writeFile(backupDialogPath, backupDialog, 'utf8');
const backupArchivePath = path.join(output, 'js', 'user-data-backup', 'archive.js');
const backupArchive = await readText(backupArchivePath);
const zipLoader = "new URL('../vendor/jszip-3.10.2.min.js', import.meta.url)";
if (backupArchive.split(zipLoader).length - 1 !== 1) {
  throw new Error('Unable to locate the upstream JSZip backup loader');
}
for (const entry of await readdir(path.join(output, 'js', 'vendor'))) {
  await rm(path.join(output, 'js', 'vendor', entry), { recursive: true, force: true });
}
await cp(path.join(projectRoot, 'ui-shim', 'vendor', 'jszip-3.10.2.min.js'),
         path.join(output, 'js', 'vendor', 'jszip-3.10.2.min.js'));

const appPath = path.join(output, 'js', 'app.js');
let app = await readText(appPath);
for (const [original, replacement] of [
  ["import { AudioManager } from './audio-manager.js';", "import { AudioManager } from '../vst-audio-manager.js';"],
  ["import { AndroidAudioManager } from './android/audio-manager.js';\n", ''],
  ["import { NativeAudioManager } from './native/audio-manager.js';\n", ''],
  ["import { IOSAudioManager } from './ios/audio-manager.js';\n", ''],
  ["import { iosAudioDriver } from './ios/audio-engine.js';\n", ''],
  ["import { isAndroidHost } from './android/bridge.js';\n", ''],
  ["import { getIOSBridge, isIOSHost } from './ios/bridge.js';\n", ''],
  ["import { listenForIOSAudioInterruptions } from './ios/audio-session.js';\n", ''],
  ["import { getBrowserAPI } from './browser/platform.js';\n", ''],
  ["import { NetworkOutputIntegration } from './electron/networkOutputIntegration.js';\n", ''],
  [`        // Lives as long as the app so the worklet keeps its Network Output port
        // across player open/close cycles (no-op outside Electron).
        this.networkOutputIntegration = new NetworkOutputIntegration(this.audioManager);
`, ''],
  ["import { LIBRARY_STYLESHEET } from './utils/app-stylesheets.js';\n", ''],
  ["import { loadStylesheet, waitForStylesheets } from './utils/classic-script-loader.js';",
    "import { waitForStylesheets } from './utils/classic-script-loader.js';"],
  [`        const AudioManagerClass = dependencies.AudioManagerClass ||
            (isAndroidHost() ? AndroidAudioManager : isIOSHost() && iosAudioDriver() === 'coreaudio' ? IOSAudioManager :
                ['wasapi','asio','miniaudio'].includes(window.electronAPI?.audioEngine?.startupDriver?.()) ? NativeAudioManager : AudioManager);`,
    '        const AudioManagerClass = dependencies.AudioManagerClass || AudioManager;'],
  ["                if (isAndroidHost()) await import('./android/openhome.js');\n", ''],
  ["                else if (isIOSHost()) await import('./ios/openhome.js');\n", ''],
  ['        if (!(this.audioManager instanceof NativeAudioManager)) await this._reconcileOutputDevice();',
    '        await this._reconcileOutputDevice();']
]) {
  if (app.split(original).length !== 2) throw new Error(`Unable to adapt VST startup: ${original}`);
  app = app.replace(original, replacement);
}
const standaloneMusicStartup = /            \/\/ Signal to the main process that we're ready to receive music files\n[\s\S]*?\n            \}\n/;
const prePresentationPlayback = /            \/\/ The archive picker needs a presented window[^\n]*\n[^\n]*isArchivePlaybackInput[^\n]*\n/;
const androidPlaybackRestore = /            if \(isAndroidHost\(\)\) \{\n                if \(this\.audioManager\.snapshot\?\.playback\?\.queueLength\) \{[\s\S]*?\n            \}\n/;
const mobileSharedFiles = /            if \(isAndroidHost\(\) \|\| isIOSHost\(\)\) \{\n                const \{ installAndroidSharedFiles \}[\s\S]*?\n            \}\n/;
const iosReload = /        if \(isIOSHost\(\)\) \{\n            const restore = await this\.prepareWebUpdate\(\);[\s\S]*?\n        \}\n/;
const iosInterruptions = /        if \(isIOSHost\(\)\) \{\n            listenForIOSAudioInterruptions\([\s\S]*?\n        \}\n/;
const browserStartupCapture = /        \/\/ Chromium needs the native window to be presented before Browser capture\n[\s\S]*?        if \(this\.browserStartupRequested\) await this\.uiManager\.showBrowserView\(\);\n\n/;
const postPresentationPlayback = /        if \(window\.pendingMusicFiles\?\.some\(isArchivePlaybackInput\)\)[^\n]*\n\n        if \(!isAndroidHost\(\)\) \{[\s\S]*?\n        \}\n\n/;
const commandLineMusic = /    \/\*\*\n     \* Process command line arguments[\s\S]*?\n    async processCommandLineArguments\(\) \{[\s\S]*?\n    \}\n/;
const archivePlaybackImport = "import { isArchivePlaybackInput } from './ui/audio-player/archive-playback-selection.js';\n";
for (const workflow of [standaloneMusicStartup, prePresentationPlayback, androidPlaybackRestore, mobileSharedFiles,
  iosReload, iosInterruptions, postPresentationPlayback, browserStartupCapture, commandLineMusic]) {
  if (!workflow.test(app)) throw new Error(`Unable to locate excluded standalone workflow: ${workflow}`);
  app = app.replace(workflow, '');
}
if (app.split(archivePlaybackImport).length !== 2) throw new Error('Unable to locate excluded archive playback import');
app = app.replace(archivePlaybackImport, '');
const remoteStartup = `            // LAN remote control (remote-v1); does nothing unless enabled in main.
            import('./remote/remote-control.js')
                .then(module => module.startRemoteControl(window))
                .catch(error => console.warn('Remote control unavailable:', error));
`;
if (app.split(remoteStartup).length !== 2) throw new Error('Unable to locate excluded remote startup');
app = app.replace(remoteStartup, '');
const standaloneMidiStartup = /        const midiPreference = name => window\.audioPreferences\?\.\[name\][\s\S]*?        midiOutput\?\.catch\(error => \{[\s\S]*?\n        \}\);\n/;
if (!standaloneMidiStartup.test(app)) throw new Error('Unable to locate the standalone MIDI device startup');
app = app.replace(standaloneMidiStartup, '');
const startupDspPrefetch = `        // Fetch and compile the WASM DSP while plugins load so worklet startup
        // does not wait for it on a cold visit.
        void this.audioManager.prefetchDspModule();
`;
if (app.split(startupDspPrefetch).length !== 2) throw new Error('Unable to locate the standalone DSP prefetch');
app = app.replace(startupDspPrefetch, '');
// The standalone measurement page and its pipeline handoff are not bundled.
const saveMeasurementHandoff = /\/\/ A suspended or monitoring context[^\n]*\n\/\/ default wait[^\n]*\nconst MEASUREMENT_HANDOFF_ASSET_TIMEOUT_MS = \d+;\n\nasync function saveMeasurementPipelineHandoff\([^\n]*\) \{[\s\S]*?\n\}\n\n/;
const configureMeasurementHandoff = /        this\.savePipelineHandoff = dependencies\.savePipelineHandoff \|\|\n[\s\S]*?\n            \)\);\n/;
const measurementNavigation = /    async openFeaturePage\([^\n]*\) \{[\s\S]*?\n    async handOffPipelineToMeasurement\([^\n]*\) \{[\s\S]*?\n    \}\n/;
if (!saveMeasurementHandoff.test(app) || !configureMeasurementHandoff.test(app) ||
    !measurementNavigation.test(app)) {
  throw new Error('Unable to locate the standalone measurement pipeline handoff');
}
app = app.replace(saveMeasurementHandoff, '').replace(configureMeasurementHandoff, '')
  .replace(measurementNavigation, `    openFeaturePage() {
        this.uiManager.setError('Measure or check the speakers in the desktop app. Export the measurement as JSON and choose Import in Distortion Correction.', false);
    }
`);
for (const [original, replacement] of [
  ["import { featureReturnTab, saveFeatureContext, saveFeatureReturnTab, takeFeatureRequest, TRANSIENT_PIPELINE_STATE_STORAGE_KEY } from '../features/measurement/return-to-effetune.js';\n", ''],
  ["const RELOAD_PIPELINE_RESTORE_VALUE = 'reload';", "const RELOAD_PIPELINE_RESTORE_VALUE = 'reload';\nconst TRANSIENT_PIPELINE_STATE_STORAGE_KEY = 'effetune_transient_pipeline_state';"],
  ["return Boolean(featureReturnTab(windowRef)) || params.has('p') ||", "return params.has('p') ||"],
  ["                saveFeatureReturnTab(null);\n                saveFeatureContext(null);\n                takeFeatureRequest();\n", ''],
  [`        window.electronAPI?.onOpenFrequencyResponseMeasurement?.(
            page => this.openFeaturePage(page === 'room-tuning'
                ? 'features/room-tuning/room-tuning.html' : 'features/measurement/measurement.html')
        );
`, ''],
  [`        const featureContext=takeFeatureRequest();
        if (featureContext) {
            const path=featureContext.page==='measurement'?'features/measurement/measurement.html':'features/room-tuning/room-tuning.html';
            await this.openFeaturePage(path,{featureContext});
        }
        else await this.maybeStartOnboardingTour();`, '        await this.maybeStartOnboardingTour();']
]) {
  if (app.split(original).length !== 2) throw new Error(`Unable to adapt the standalone measurement return: ${original}`);
  app = app.replace(original, replacement);
}
// The desktop measurement handoff can auto-adopt the next saved model.
// Mixwright imports and selects the user's chosen file directly.
const distortionPath = path.join(output, 'plugins', 'others', 'speaker_distortion_correction.js');
const distortion = await readText(distortionPath);
const requestTime = '            if (!this.ms) this.mr = Date.now();';
if (distortion.split(requestTime).length !== 2) throw new Error('Unable to locate the distortion measurement handoff');
await writeFile(distortionPath, distortion.replace(requestTime, ''), 'utf8');
const headphonePath = path.join(output, 'plugins', 'eq', 'headphone_eq.js');
const headphone = await readText(headphonePath);
const loadHeadphoneUrl = '    const raw = address.href;';
const headphoneSearchPlaceholder = 'Search headphones or paste a measurement URL';
const headphoneSearchRecovery = 'paste a measurement URL, or load a file';
const validateHeadphoneSelection = '    if (saved !== undefined && (!rows.length || !Array.from(rows).every(Boolean) ||';
if (headphone.split(loadHeadphoneUrl).length !== 2 ||
    headphone.split(headphoneSearchPlaceholder).length !== 2 ||
    !headphone.includes(headphoneSearchRecovery) ||
    headphone.split(validateHeadphoneSelection).length !== 2) {
  throw new Error('Unable to adapt Headphone EQ links or selection validation');
}
await writeFile(headphonePath, headphone
  .replace(headphoneSearchPlaceholder, 'Search headphones or paste an AutoEQ link')
  .replaceAll(headphoneSearchRecovery, 'paste an official AutoEQ link, or choose Load Measurement')
  .replace(validateHeadphoneSelection,
    `    const hasSavedSelection = saved !== undefined && !(Array.isArray(saved) && saved.length === 0);
${validateHeadphoneSelection.replace('saved !== undefined', 'hasSavedSelection')}`)
  .replace(loadHeadphoneUrl, `${loadHeadphoneUrl}
    if (!raw.startsWith('https://raw.githubusercontent.com/jaakkopasanen/AutoEq/')) {
      this._setStatus('For measurements outside the AutoEQ project, download the file and choose Load Measurement.', 'error');
      this._renderStatus();
      return false;
    }`), 'utf8');
const spaceGuardImport = "import { installSpaceKeyGuard } from './utils/space-key-guard.js';";
if (app.split(spaceGuardImport).length !== 2 || app.split('installSpaceKeyGuard();').length !== 2) {
  throw new Error('Unable to locate the upstream Space key guard installation');
}
app = app.replace(spaceGuardImport,
  "import { installVstSpaceKeyHandler } from '../vst-space-key.js';")
  .replace('installSpaceKeyGuard();', 'installVstSpaceKeyHandler();');
const libraryConstantsImport = `import { normalizeMusicLibraryStartupView } from './library/constants.js';`;
if (!app.includes(libraryConstantsImport)) {
  throw new Error('Unable to locate the music-library constants import');
}
app = app.replace(libraryConstantsImport,
  `const normalizeMusicLibraryStartupView = () => 'tracks';`);
const earlyStartupView = `            // Open the configured startup view before the effect pipeline can paint.
            // The same promise is awaited once startup content has been handled.
            void this.applyStartupViewPreference();
`;
if (app.split(earlyStartupView).length - 1 !== 1) {
  throw new Error('Unable to locate the early startup-view navigation in js/app.js');
}
// Native DSP readiness arrives during initAudio. Keep the final awaited
// navigation, while app-starting still hides the effect pipeline.
app = app.replace(earlyStartupView, '');
const startupViewPreference = /    applyStartupViewPreference\(\) \{[\s\S]*?\n    \}\n\n    async openConfiguredStartupView\(\) \{[\s\S]*?\n    \}\n\n    \/\*\*\n     \* Initialize and build pipeline/;
if (!startupViewPreference.test(app)) {
  throw new Error('Unable to locate the music-library startup preference');
}
app = app.replace(startupViewPreference, `    applyStartupViewPreference() {
        this.startupViewPreferencePromise ??= this.openConfiguredStartupView();
        return this.startupViewPreferencePromise;
    }

    async openConfiguredStartupView() {
        if (this.startupConfig?.startupView === 'visualizer') {
            try {
                if (await this.uiManager?.showVisualizerView?.() && this.startupConfig.visualizerStartupExpanded === true) {
                    this.uiManager.visualizerView.setExpanded(true);
                }
            }
            catch (error) {
                console.error('Error opening Visualizer startup view:', error);
                this.uiManager?.setError?.('Visualizer could not be opened. Please try the Visualizer button.', true);
            }
        }
    }

    /**
     * Initialize and build pipeline`);

const unconditionalPipelineReset = `        // Set the pipeline in audioManager
        this.audioManager.pipelineA = plugins;
        this.audioManager.setCurrentPipeline('A');`;
const upstreamDualPipelineRestore = `        // Set the pipeline in audioManager
        this.audioManager.pipelineA = plugins;
        if (restoredDualPipeline) {
            this.audioManager.pipelineB = restoredPipelineB;
            this.audioManager.setCurrentPipeline(restoredCurrentPipeline);
        } else {
            this.audioManager.setCurrentPipeline('A');
        }`;
if (app.includes(unconditionalPipelineReset)) {
  app = app.replace(unconditionalPipelineReset, `        // A dual-pipeline VST state was already assigned above. Only the
        // legacy single-pipeline path should force pipeline A.
        if (!(savedState && savedState.pipelineA && savedState.pipelineB !== undefined)) {
            this.audioManager.pipelineA = plugins;
            this.audioManager.setCurrentPipeline('A');
        }`);
} else if (!app.includes(upstreamDualPipelineRestore)) {
  throw new Error('Unable to locate the initial pipeline assignment in js/app.js');
}
const dualPipelineRestoreMarker = `        // Handle dual pipeline format
        if (savedState && savedState.pipelineA && savedState.pipelineB !== undefined) {`;
if (!app.includes(dualPipelineRestoreMarker)) {
  throw new Error('Unable to locate the saved-state pipeline restoration');
}
app = app.replace(dualPipelineRestoreMarker, `        const automationWatermark =
            savedState?.automation?.logicalPluginIdWatermark;
        if (Number.isInteger(automationWatermark) && automationWatermark >= 0) {
            this.pluginManager.nextPluginId = Math.max(
                this.pluginManager.nextPluginId, automationWatermark + 1);
        }

${dualPipelineRestoreMarker}`);
const createRestoredPlugin = `const plugin = this.pluginManager.createPlugin(pluginState.name);`;
const restoredPluginMatches = app.split(createRestoredPlugin).length - 1;
if (restoredPluginMatches !== 3) {
  throw new Error(`Expected three state-restoration plug-in creation sites, found ${restoredPluginMatches}`);
}
const restoredPluginWithReservation = `if (Number.isInteger(pluginState.id) && pluginState.id > 0) {
                        this.pluginManager.nextPluginId = Math.max(
                            this.pluginManager.nextPluginId, pluginState.id + 1);
                    }
                    ${createRestoredPlugin}
                    if (Number.isInteger(pluginState.id) && pluginState.id > 0) {
                        plugin.id = pluginState.id;
                    }`;
app = app.replaceAll(createRestoredPlugin, restoredPluginWithReservation);
const restoredPluginFailure =
  "console.warn(`Failed to create plugin '${pluginState.name}': ${error.message}`);";
const restoredPluginFailureMatches = app.split(restoredPluginFailure).length - 1;
if (restoredPluginFailureMatches !== 3) {
  throw new Error(`Expected three state-restoration failure sites, found ${restoredPluginFailureMatches}`);
}
app = app.replaceAll(restoredPluginFailure, `${restoredPluginFailure}
                    if (!this.audioManager.unsupportedWarningShown) {
                        this.audioManager.unsupportedWarningShown = true;
                        this.startupWarningMessage = 'Some effects are unavailable and were bypassed.';
                        this.uiManager.setError('Some effects are unavailable and were bypassed.', false);
                    }`);
const restoreDoubleBlind = /    async restoreDoubleBlindTestFromUrl\(\) \{[\s\S]*?\n    \}\n\n    setStartupWarning/;
if (!restoreDoubleBlind.test(app)) {
  throw new Error('Unable to locate Double Blind Test URL restoration');
}
app = app.replace(restoreDoubleBlind, `    async restoreDoubleBlindTestFromUrl() {}

    setStartupWarning`);
const initialStartupClass = /function applyInitialStartupViewClass\(config, windowRef = window\) \{[\s\S]*?\n\}\n/;
if (!initialStartupClass.test(app)) {
  throw new Error('Unable to locate the initial library startup class helper');
}
app = app.replace(initialStartupClass, 'function applyInitialStartupViewClass() {}\n');
app = app.replace(`            applyInitialStartupViewClass(config, windowRef);\n`, '');
const publishInitialConfig = `            windowRef.appConfig = config;`;
if (!app.includes(publishInitialConfig)) {
  throw new Error('Unable to locate the initial config publication in js/app.js');
}
app = app.replace(publishInitialConfig, `            if (!windowRef.__effetuneNativeSpectrum) config.spectrumOverlayQuality = 'normal';
${publishInitialConfig}
            if (Number.isInteger(config.columns) && config.columns >= 1 && config.columns <= 8) {
                localStorage.setItem('pipelineColumns', String(config.columns));
            }`);
await writeFile(appPath, app, 'utf8');

const routingDialogPath = path.join(
  output, 'js', 'ui', 'pipeline', 'pipeline-routing-dialog.js');
let routingDialog = await readText(routingDialogPath);
const upstreamChannelOptions = `        // Define channel options - changed for multi-channel support
        const channelOptions = [
            { text: 'Stereo', value: '' },  // Default - process first 2 channels only (null)
            { text: 'All', value: 'A' },    // All channels
            { text: 'Left', value: 'L' },   // Left channel only
            { text: 'Right', value: 'R' },  // Right channel only
            { text: '3+4', value: '34' },   // Channels 3 & 4 as stereo pair
            { text: '5+6', value: '56' },   // Channels 5 & 6 as stereo pair
            { text: '7+8', value: '78' },   // Channels 7 & 8 as stereo pair
            { text: '9+10', value: '910' },
            { text: '11+12', value: '1112' },
            { text: '13+14', value: '1314' },
            { text: '15+16', value: '1516' }
        ];

        // Routing can be prepared before the output device is active.
        for (let i = 3; i <= 16; i++) {
            channelOptions.push({ text: \`Ch \${i}\`, value: String(i) });
        }

        // Fixed-channel hosts expose their supported layout; other hosts may prepare routing offline.
        const outputChannelCount = this.pipelineCore.audioManager?.outputChannelCount ?? 16;
        channelOptions.filter(option => getPluginExecutionChannelMode(option.value || null, outputChannelCount)).forEach(option => {
            const optionEl = document.createElement('option');
            optionEl.value = option.value;
            optionEl.textContent = option.text;
            // Compare plugin.channel with option value
            const currentChannelValue = plugin.channel === null ? '' : plugin.channel;
            optionEl.selected = currentChannelValue === option.value;
            channelSelect.appendChild(optionEl);
        });`;
if (routingDialog.split(upstreamChannelOptions).length - 1 !== 1) {
  throw new Error('Unable to locate the upstream 16-channel routing options');
}
routingDialog = routingDialog.replace(upstreamChannelOptions, `        // The VST engine supports up to eight channels. Keep a restored wider
        // route visible without offering it for a new selection.
        const currentChannelValue = plugin.channel === null ? '' : plugin.channel;
        const channelOptions = [
            { text: 'Stereo', value: '' },
            { text: 'All', value: 'A' },
            { text: 'Left', value: 'L' },
            { text: 'Right', value: 'R' },
            { text: '3+4', value: '34' },
            { text: '5+6', value: '56' },
            { text: '7+8', value: '78' }
        ];
        for (let i = 3; i <= 8; i++) {
            channelOptions.push({ text: \`Ch \${i}\`, value: String(i) });
        }
        if (!channelOptions.some(option => option.value === currentChannelValue)) {
            channelOptions.push({
                text: \`Unavailable in this plug-in (\${currentChannelValue})\`,
                value: currentChannelValue,
                disabled: true
            });
        }

        channelOptions.forEach(option => {
            const optionEl = document.createElement('option');
            optionEl.value = option.value;
            optionEl.textContent = option.text;
            optionEl.disabled = option.disabled === true;
            optionEl.selected = currentChannelValue === option.value;
            channelSelect.appendChild(optionEl);
        });`);
await writeFile(routingDialogPath, routingDialog, 'utf8');

const visualizerViewPath = path.join(output, 'js', 'visualizer', 'visualizer-view.js');
let visualizerView = await readText(visualizerViewPath);
const playerMetadata = /    metadata\(\) \{[\s\S]*?\n    \}(?=\n    lyrics\()/;
const playerLyrics = /    lyrics\(\) \{[\s\S]*?\n    \}(?=\n    playbackTarget\()/;
if (!playerMetadata.test(visualizerView) || !playerLyrics.test(visualizerView)) {
  throw new Error('Unable to locate the Visualizer metadata provider');
}
visualizerView = visualizerView.replace(playerMetadata, `    metadata() {
        return this.uiManager.audioManager.getNowPlayingMetadata();
    }`).replace(playerLyrics, `    lyrics() {
        if (!this.hasLyrics) return null;
        return this.uiManager.audioManager.getVisualizerLyrics?.() ?? null;
    }`);
const lyricsSeekTime = /    lyricsSeekTime\(event\) \{[\s\S]*?\n    \}(?=\n    seekToLyrics\()/;
if (!lyricsSeekTime.test(visualizerView)) {
  throw new Error('Unable to locate the Visualizer lyrics seek provider');
}
visualizerView = visualizerView.replace(lyricsSeekTime, '    lyricsSeekTime(event) { return null; }');
// Counters share the latency-corrected, bounded host display clock with lyrics,
// including its forward-playback floor and exact resets on seeks and play-state edges.
const counterProvider = /    counters\(now = performance\.now\(\)\) \{[\s\S]*?\n    \}\n(?=    resetCounter)/;
const videoProvider = /    videoFrame\(\) \{[\s\S]*?\n    \}\n(?=    async openPresets)/;
if (!counterProvider.test(visualizerView) || !videoProvider.test(visualizerView)) {
  throw new Error('Unable to locate the Visualizer transport and video providers');
}
visualizerView = visualizerView.replace(counterProvider, `    counters(now = performance.now()) {
        const transport = this.uiManager.audioManager.getHostTransport();
        return new Map(this.layout.items.filter(item => item.type === 'counter').map(item => [item.id, {
            time: this.uiManager.audioManager.getHostDisplaySeconds(now) ?? 0,
            trackIndex: 0, external: false, playing: transport?.playing === true,
            speed: 1, source: 'vst-host-project', stamp: now / 1000
        }]));
    }
`).replace(videoProvider, '    videoFrame() { return null; }\n');
for (const integration of [
  "import { SynchronizedVideo } from '../ui/audio-player/synchronized-video.js';\n",
  "import { formatTrackInformation, getTrackInformation } from '../ui/audio-player/track-information.js';\n",
  "import { hasPlaybackRegionDescriptor } from '../ui/audio-player/playback-region.js';\n",
  "import { getMidiLyricsData } from '../midi/lyrics-timeline.js';\n",
  '        this.video = new SynchronizedVideo();\n',
  "        this.video.setEnabled(this.layout.items.some(item => item.type === 'video'));\n",
  '        this.video.setActive(!!this.feed?.visible);\n',
  '        this.video.setActive(visible || !!this.feed?.visible);\n'
]) {
  if (visualizerView.split(integration).length !== 2) {
    throw new Error('Unable to locate an excluded Visualizer video integration');
  }
  visualizerView = visualizerView.replace(integration, '');
}
const visualizerMidiProvider = /        this\.sources = new VisualizerSources\(uiManager\.audioManager,\n[\s\S]*?\n(?=        this\.currentPresetName)/;
if (!visualizerMidiProvider.test(visualizerView)) throw new Error('Unable to locate the Visualizer MIDI source');
visualizerView = visualizerView.replace(visualizerMidiProvider, `        this.sources = new VisualizerSources(uiManager.audioManager,
            () => uiManager.audioManager.getLiveMidiPresentation?.() ?? null);
`);
await writeFile(visualizerViewPath, visualizerView, 'utf8');

const visualizerMidiPath = path.join(output, 'js', 'visualizer', 'visualizer-midi.js');
let visualizerMidi = await readText(visualizerMidiPath);
const liveMidiBeat = '                beat: null, chord: inferMidiChord(notes) };';
const liveMidiClock = '                position: presentation.position, playing: true, paused: false, speed: 1,';
if (visualizerMidi.split(liveMidiBeat).length !== 2 || visualizerMidi.split(liveMidiClock).length !== 2) {
  throw new Error('Unable to locate the Visualizer live MIDI clock');
}
visualizerMidi = visualizerMidi.replace(liveMidiClock, `                position: presentation.position, playing: presentation.playing, paused: presentation.paused, speed: 1,`)
  .replace(liveMidiBeat, `                beat: presentation.beat, beatAt: presentation.beatAt, chord: inferMidiChord(notes) };`);
await writeFile(visualizerMidiPath, visualizerMidi, 'utf8');

const visualizerSourcesPath = path.join(output, 'js', 'visualizer', 'visualizer-sources.js');
const visualizerSources = await readText(visualizerSourcesPath);
const eventListProvider = /    getMidiEventList\(\) \{[\s\S]*?\n    \}(?=\n\n    _syncMidiMixerMetering)/;
if (!eventListProvider.test(visualizerSources)) throw new Error('Unable to locate the Visualizer MIDI event list source');
const scoreBeatImport = "import { midiBeatAt } from '../midi/smf-timeline.js';\n";
const scoreBeatModulator = `        const midi = this.modulatorKeys.beat ? this.getMidiPresentation() : null;
        // MIDI playback supplies the file's quarter-note grid; otherwise extrapolate the
        // detected beat between telemetry frames so every rendered frame moves smoothly.
        const position = midi?.hasMidi && midi.timeline ? midiBeatAt(midi.timeline, midi.position).quarter
            : beatPositionAt(beat, performance.now() / 1000);`;
if (visualizerSources.split(scoreBeatImport).length !== 2 || visualizerSources.split(scoreBeatModulator).length !== 2) {
  throw new Error('Unable to locate the Visualizer beat modulation source');
}
await writeFile(visualizerSourcesPath, visualizerSources.replace(scoreBeatImport, '')
  .replace(scoreBeatModulator, `        // Use the host beat grid when available, then fall back to the audio detector.
        const clock = this.modulatorKeys.beat ? this.audioManager.getHostBeatPresentation?.() : null;
        const position = clock?.beat.quarter ?? beatPositionAt(beat, performance.now() / 1000);`)
  .replace(eventListProvider, `    getMidiEventList() {
        const presentation = this.getMidiPresentation();
        return presentation?.eventRows ? { live: true, rows: presentation.eventRows,
            position: presentation.eventRows.at(-1)?.seconds ?? 0 } : null;
    }`).replace("import { getMidiEventList } from '../midi/event-list.js';\n", ''), 'utf8');

const visualizerAnalyzerPath = path.join(output, 'js', 'visualizer', 'visualizer-analyzer-display.js');
const visualizerAnalyzer = await readText(visualizerAnalyzerPath);
const visualizerRhythmClock = '            const clock = midi?.beat ? midi : null;';
if (visualizerAnalyzer.split(visualizerRhythmClock).length !== 2) {
  throw new Error('Unable to locate the Visualizer Rhythm Analyzer clock');
}
await writeFile(visualizerAnalyzerPath, visualizerAnalyzer.replace(visualizerRhythmClock,
  `            const clock = item.params?.preferMidi === false ? null : this.sources.audioManager.getHostBeatPresentation?.();`), 'utf8');

const midiEventListPath = path.join(output, 'js', 'visualizer', 'visualizer-midi-event-list.js');
const midiEventList = await readText(midiEventListPath);
const eventListPosition = 'cell(row.position, 1, y, position.flatMap((text, index) => [';
const eventListHeading = 'COLUMNS.forEach((label, column) => cell(label, column, headerHeight / 2));';
if (!midiEventList.includes(eventListPosition) || !midiEventList.includes(eventListHeading)) {
  throw new Error('Unable to locate the Visualizer MIDI event list position display');
}
await writeFile(midiEventListPath, midiEventList
  .replace(eventListPosition, 'cell(row.position, 1, y, data?.live ? null : position.flatMap((text, index) => [')
  .replace(eventListHeading, `COLUMNS.forEach((label, column) => cell(data?.live && column === 1 ? 'Time (s)' : label, column, headerHeight / 2));`), 'utf8');

const visualizerRendererPath = path.join(output, 'js', 'visualizer', 'visualizer-renderer.js');
let visualizerRenderer = await readText(visualizerRendererPath);
for (const integration of [
  "import { isPwaNetworkArtworkUrl } from '../network-music/pwa-connection.js';\n",
  "            if (isPwaNetworkArtworkUrl(url)) image.crossOrigin = 'anonymous';\n"
]) {
  if (visualizerRenderer.split(integration).length !== 2) {
    throw new Error('Unable to locate excluded network artwork integration');
  }
  visualizerRenderer = visualizerRenderer.replace(integration, '');
}
await writeFile(visualizerRendererPath, visualizerRenderer, 'utf8');

const tourPath = path.join(output, 'js', 'ui', 'onboarding-tour.js');
let tour = await readText(tourPath);
for (const [original, replacement] of [
  ["    { id: 'browser', target: '#browserButton' },\n", ''],
  ["{ id: 'sound', target: '#openMusicButton', mobileTarget: '#mobilePlayerView .mobile-open-music', mobileBody: true, view: 'player' }", "{ id: 'sound', target: '#pipeline' }"],
  ["{ id: 'views', target: '#openLibraryButton', mobileTarget: '.mobile-bottom-button[data-view=\"library\"]', mobileBody: true }", "{ id: 'views', target: '#visualizerButton' }"],
  ["{ id: 'help', target: '#whatsThisLink', mobileTarget: null, mobileBody: true }", "{ id: 'help', target: '#settingsMenuButton' }"]
]) {
  if (tour.split(original).length !== 2) throw new Error('Unable to adapt an upstream tour target');
  tour = tour.replace(original, replacement);
}
await writeFile(tourPath, tour, 'utf8');

const eventHandlerPath = path.join(output, 'js', 'ui', 'pipeline', 'ui-event-handler.js');
let eventHandler = await readText(eventHandlerPath);
const musicAttachmentsImport = "import { attachLyricsFiles, attachArtworkFiles } from '../audio-player/lyrics-file-links.js';\n";
const musicExtensions = /^import \{ SUPPORTED_AUDIO_EXTENSIONS \} from '\.\.\/\.\.\/library\/constants\.js';\nimport \{ getArchiveFormat \} from '\.\.\/\.\.\/library\/archive\/archive-reader\.js';\n\nconst PLAYBACK_AUDIO_EXTENSIONS[\s\S]*?(const PLAYLIST_EXTENSION_PATTERN = [^\n]+)\n\nfunction isSupportedPlaybackAudioFile\(file\) \{[\s\S]*?\n\}/m;
const musicFiles = /                    \/\/ Check for music files\n                    const musicFiles = files\.filter\(isSupportedPlaybackAudioFile\);\n/;
const musicDrop = /                    \/\/ Process music files \(if any and no preset files\)\n[\s\S]*?\n                    \}(?=\s*return false;)/;
if (eventHandler.split(musicAttachmentsImport).length !== 2 || !musicDrop.test(eventHandler) ||
    !musicExtensions.test(eventHandler) || !musicFiles.test(eventHandler)) {
  throw new Error('Unable to locate the excluded music lyrics attachment workflow');
}
eventHandler = eventHandler.replace(musicAttachmentsImport, '').replace(musicDrop, '')
  .replace(musicExtensions, '$1')
  .replace(musicFiles, '');
await writeFile(eventHandlerPath, eventHandler, 'utf8');

const visualizerEditorPath = path.join(output, 'js', 'visualizer', 'visualizer-editor.js');
let visualizerEditor = await readText(visualizerEditorPath);
const visualizerAddChoices = 'byLabel(ITEM_TYPES.map(type =>';
if (visualizerEditor.split(visualizerAddChoices).length - 1 !== 1) {
  throw new Error('Unable to locate Visualizer add-item choices');
}
visualizerEditor = visualizerEditor.replace(visualizerAddChoices,
  "byLabel(ITEM_TYPES.filter(type => !['video', 'playback-control', 'seek-bar', 'track-info'].includes(type)).map(type =>");
const visualizerChannels = /^            const channels = \[.*?\];\n(?=[\s\S]*?this\.field\(properties, this\.t\('visualizer\.channel')/gm;
if ([...visualizerEditor.matchAll(visualizerChannels)].length !== 1) {
  throw new Error('Unable to locate Visualizer channel choices');
}
visualizerEditor = visualizerEditor.replace(visualizerChannels, `            const channels = [['', '1–2'], ['L', 'L'], ['R', 'R'], ...Array.from({ length: 3 }, (_, i) => [\`\${i * 2 + 3}\${i * 2 + 4}\`, \`\${i * 2 + 3}–\${i * 2 + 4}\`]), ...Array.from({ length: 8 }, (_, i) => [\`\${i + 1}\`, \`\${i + 1}\`])];
            const unavailableChannel = item.channel && !channels.some(([value]) => value === item.channel);
            if (unavailableChannel) channels.push([item.channel, \`Unavailable in this plug-in (\${item.channel})\`]);
`).replace("            this.field(properties, this.t('visualizer.channel', 'Channel'),", `            const channelSelect = this.field(properties, this.t('visualizer.channel', 'Channel'),`)
  .replace('{ values: channels, disabled: midiMode });', `{ values: channels, disabled: midiMode });
            if (unavailableChannel) {
                for (const option of channelSelect.options) option.disabled = option.value === item.channel;
            }`);
await writeFile(visualizerEditorPath, visualizerEditor, 'utf8');

const pitchMeterPath = path.join(output, 'plugins', 'analyzer', 'pitch_meter.js');
let pitchMeter = await readText(pitchMeterPath);
const pitchMeterTelemetryStart = `        const snapshot = this.parseTelemetryFrame(frame);
        if (!snapshot) return;
        if (this.activeGeneration === null) {`;
if (pitchMeter.split(pitchMeterTelemetryStart).length - 1 !== 1) {
  throw new Error('Unable to locate the Pitch Meter telemetry epoch boundary');
}
// Native topology rebuilds replace kernels while retaining the UI and tap ID.
// Frame counters, generations and time fences belong to the physical source.
pitchMeter = pitchMeter.replace(pitchMeterTelemetryStart, `        const snapshot = this.parseTelemetryFrame(frame);
        if (!snapshot) return;
        if (frame.source && frame.source !== this.telemetrySource) {
            this.telemetrySource = frame.source;
            this.activeGeneration = null;
            this.generationFence = null;
            this.timeFence = null;
            this.clearHistory();
        }
        if (this.activeGeneration === null) {`);
await writeFile(pitchMeterPath, pitchMeter, 'utf8');

const rhythmAnalyzerPath = path.join(output, 'plugins', 'analyzer', 'rhythm_analyzer.js');
const rhythmAnalyzer = await readText(rhythmAnalyzerPath);
const rhythmScoreClock = `        // The effect follows the music player's MIDI score; the Visualizer item receives its own snapshots.
        const audioManager = window.audioManager;
        const clock = audioManager?.powerPolicyController?.player?.contextManager?.getMidiBeatClock?.() ?? null;`;
if (rhythmAnalyzer.split(rhythmScoreClock).length !== 2) {
  throw new Error('Unable to locate the Rhythm Analyzer MIDI clock');
}
await writeFile(rhythmAnalyzerPath, rhythmAnalyzer.replace(rhythmScoreClock, `        const audioManager = window.audioManager;
        const clock = audioManager?.getHostBeatPresentation?.() ?? null;`), 'utf8');

const fifteenBandGeqPath = path.join(output, 'plugins', 'eq', 'fifteen_band_geq.js');
let fifteenBandGeq = await readText(fifteenBandGeqPath);
const fifteenBandGeqRefresh = `            if (this.sliders && this.sliders[i]) {
                this.sliders[i].value = this['b' + i];
                window.uiManager?.refreshRangeFillStyling?.(this.sliders[i]);
            }
            if (this.valueDisplays && this.valueDisplays[i]) {
                this.valueDisplays[i].textContent = this['b' + i].toFixed(1) + ' dB';
            }`;
if (fifteenBandGeq.split(fifteenBandGeqRefresh).length - 1 !== 1) {
  throw new Error('Unable to locate the Fifteen Band GEQ refresh pair');
}
fifteenBandGeq = fifteenBandGeq.replace(fifteenBandGeqRefresh, `            const slider = this.sliders?.[i];
            const valueDisplay = this.valueDisplays?.[i];
            if (this.isHeldByUser(slider) || this.isHeldByUser(valueDisplay)) continue;
            if (slider) {
                slider.value = this['b' + i];
                window.uiManager?.refreshRangeFillStyling?.(slider);
            }
            if (valueDisplay) {
                valueDisplay.textContent = this['b' + i].toFixed(1) + ' dB';
            }`);
await writeFile(fifteenBandGeqPath, fifteenBandGeq, 'utf8');

const tiltEqPath = path.join(output, 'plugins', 'eq', 'tilt_eq.js');
let tiltEq = await readText(tiltEqPath);
const tiltEqPivotRefresh = `            pivotLogSlider.value = this.f0;
            window.uiManager?.refreshRangeFillStyling?.(pivotLogSlider);
            // The Hz box only commits on change/Enter, so a half-typed entry lives
            // in the DOM and nowhere else; overwriting it mid-edit would discard it.
            if (!this.isHeldByUser(pivotHzInput)) {
                pivotHzInput.value = Math.round(Math.exp(this.f0));
            }`;
if (tiltEq.split(tiltEqPivotRefresh).length - 1 !== 1) {
  throw new Error('Unable to locate the Tilt EQ pivot refresh pair');
}
tiltEq = tiltEq.replace(tiltEqPivotRefresh, `            const pivotFrequencyHeld =
                this.isHeldByUser(pivotLogSlider) || this.isHeldByUser(pivotHzInput);
            if (!pivotFrequencyHeld) {
                pivotLogSlider.value = this.f0;
                window.uiManager?.refreshRangeFillStyling?.(pivotLogSlider);
                pivotHzInput.value = Math.round(Math.exp(this.f0));
            }`);
await writeFile(tiltEqPath, tiltEq, 'utf8');

const pluginManagerPath = path.join(output, 'js', 'plugin-manager.js');
let pluginManager = await readText(pluginManagerPath);
const pluginManagerClass = 'export class PluginManager {';
const pluginAvailability = '    isPluginAvailable(name) {\n';
const pluginLookup = '        const PluginClass = this.pluginClasses[name];';
if ([pluginManagerClass, pluginAvailability, pluginLookup].some(anchor => pluginManager.split(anchor).length !== 2)) {
  throw new Error('Unable to locate plug-in availability and creation for the SoundFont Note Player alias');
}
pluginManager = pluginManager.replace(pluginManagerClass, `// Existing states and presets can refer to the instrument by its old name or stable DSP type.
function resolvePluginName(name) {
    return name === 'SFZ Note Player' || name === 'SFZNotePlayerPlugin' ? 'SoundFont Note Player' : name;
}

${pluginManagerClass}`)
  .replace(pluginAvailability, `${pluginAvailability}        name = resolvePluginName(name);\n`)
  .replace(pluginLookup, '        const PluginClass = this.pluginClasses[resolvePluginName(name)];');
await writeFile(pluginManagerPath, pluginManager, 'utf8');

const historyPath = path.join(output, 'js', 'ui', 'pipeline', 'history-manager.js');
let history = await readText(historyPath);
const historyClass = 'export class HistoryManager {';
const historySerialization =
  `        // Undo copies keep only the hosted plug-in body hash; the plug-in restores the body from it.
        return omitStateBody(this.pipelineManager.core.getSerializablePluginState(plugin, true, false, false));`;
const historyApply = 'applySerializedState(plugin, pluginState);';
if (history.split(historyClass).length !== 2 ||
    history.split(historySerialization).length !== 2 ||
    history.split(historyApply).length !== 4) {
  throw new Error('Unable to locate shared history serialization and state application');
}
history = history.replace(historyClass, `// Keep hosted bodies for as long as their snapshots are reachable.
// Snapshot equality compares the compact state and its body hash.
const hostedHistoryBodies = new WeakMap();

function applyHistoryPluginState(plugin, state) {
    const body = hostedHistoryBodies.get(state);
    applySerializedState(plugin, body === undefined ? state : { ...state, st: body });
}

${historyClass}`)
  .replace(historySerialization, `        const state = {
            ...this.pipelineManager.core.getSerializablePluginState(plugin, true, false, false),
            id: plugin.id
        };
        const snapshot = omitStateBody(state);
        if (snapshot !== state) hostedHistoryBodies.set(snapshot, plugin.st ?? state.st);
        return snapshot;`)
  .replaceAll(historyApply, 'applyHistoryPluginState(plugin, pluginState);');
const historyCreate =
  `const plugin = this.pipelineManager.pluginManager.createPlugin(pluginState.nm);`;
const historyCreateMatches = history.split(historyCreate).length - 1;
if (historyCreateMatches !== 3) {
  throw new Error(`Expected three history restoration sites, found ${historyCreateMatches}`);
}
history = history.replaceAll(historyCreate, `if (Number.isInteger(pluginState.id) && pluginState.id > 0) {
                        this.pipelineManager.pluginManager.nextPluginId = Math.max(
                            this.pipelineManager.pluginManager.nextPluginId, pluginState.id + 1);
                    }
                    ${historyCreate}
                    if (plugin && Number.isInteger(pluginState.id) && pluginState.id > 0) {
                        plugin.id = pluginState.id;
                    }`);
const historyRebuild = `this.audioManager.rebuildPipeline();`;
if (history.split(historyRebuild).length - 1 !== 1) {
  throw new Error('Expected one undo/redo pipeline rebuild site');
}
history = history.replace(historyRebuild, `void this.audioManager.synchronizeHistoryState();`);
const historyWorkletUpdate = `            // Update worklet directly without rebuilding pipeline
            this.pipelineManager.core.updateWorkletPlugins();`;
if (history.split(historyWorkletUpdate).length - 1 !== 1) {
  throw new Error('Expected one redundant undo/redo worklet update site');
}
history = history.replace(historyWorkletUpdate, '');
await writeFile(historyPath, history, 'utf8');

const itemBuilderPath = path.join(output, 'js', 'ui', 'pipeline', 'pipeline-item-builder.js');
let itemBuilder = await readText(itemBuilderPath);
const saveUIState = `    saveUIState() {
        this.pipelineManager?.historyManager?.saveState({ uiOnly: true });`;
if (itemBuilder.split(saveUIState).length !== 2) {
  throw new Error('Unable to locate effect UI state persistence');
}
itemBuilder = itemBuilder.replace(saveUIState, `    saveUIState() {
        this.audioManager.persistPluginUIState();
        this.pipelineManager?.historyManager?.saveState({ uiOnly: true });`);
await writeFile(itemBuilderPath, itemBuilder, 'utf8');

const sectionHandlerPath = path.join(output, 'js', 'ui', 'pipeline', 'pipeline-section-handler.js');
let sectionHandler = await readText(sectionHandlerPath);
const sectionUIState = `        this.updateAllTooltips();
        this.pipelineManager?.historyManager?.saveState({ uiOnly: true });
        this.pipelineCore.updateURL();`;
if (sectionHandler.split(sectionUIState).length !== 2) {
  throw new Error('Unable to locate section UI state persistence');
}
sectionHandler = sectionHandler.replace(sectionUIState, `        this.updateAllTooltips();
        this.pipelineCore.itemBuilder.saveUIState();`);
await writeFile(sectionHandlerPath, sectionHandler, 'utf8');

// Only Web MIDI is available in the VST WebView. Drop the mobile backends
// before they pull the excluded music player into the module graph.
const midiManagerPath = path.join(output, 'js', 'midi', 'midi-controller-manager.js');
let midiManager = await readText(midiManagerPath);
for (const [original, replacement] of [
  ["import { isAndroidHost, getAndroidBridge } from '../android/bridge.js';\n", ''],
  ["import { getIOSBridge, isIOSHost } from '../ios/bridge.js';\n", ''],
  ["import { requestAndroidMidiAccess, prepareAndroidMidiConfiguration, subscribeAndroidMidiActions } from '../android/midi.js';\n", ''],
  ['    if (isAndroidHost(this.window)) this.unsubscribeNativeActions = subscribeAndroidMidiActions(this.window);\n', ''],
  ['isAndroidHost(this.window) ? [] : this.store.mappings', 'this.store.mappings'],
  ["isAndroidHost(this.window) || isIOSHost(this.window) || typeof this.navigator?.requestMIDIAccess === 'function'", "typeof this.navigator?.requestMIDIAccess === 'function'"],
  [`    if (isAndroidHost(this.window)) {
      await this.syncNativeConfiguration();
      if (this.disposed) return;
    }
`, ''],
  [`  syncNativeConfiguration() {
    const config = prepareAndroidMidiConfiguration(this.store, this.adapter, this.learnActive);
    const pending = (this.nativeConfigPromise || Promise.resolve()).catch(() => {}).then(() =>
      getAndroidBridge().request('midi.configure', config));
    this.nativeConfigPromise = pending;
    return pending;
  }

`, ''],
  [`if (isIOSHost(this.window)) request = requestAndroidMidiAccess(getIOSBridge(this.window), { closeInputs: true });
      else if (isAndroidHost(this.window)) request = requestAndroidMidiAccess();
      else request =`, 'request ='],
  ['    const wasLearning = this.learnActive;\n', ''],
  [`    if (wasLearning && !this.disposed && isAndroidHost(this.window)) {
      void this.syncNativeConfiguration().catch(error => console.error('Android MIDI learn cleanup failed:', error));
    }
`, '']
]) {
  if (!midiManager.includes(original)) throw new Error(`Unable to adapt mobile MIDI integration: ${original}`);
  midiManager = midiManager.replaceAll(original, replacement);
}
await writeFile(midiManagerPath, midiManager, 'utf8');
await rm(path.join(output, 'js', 'android', 'midi.js'), { force: true });

// Controller targets share a pure player-speed utility even when no player is packaged.
await cp(path.join(source, 'js', 'ui', 'audio-player', 'playback-speed.js'),
         path.join(output, 'js', 'midi', 'playback-speed.js'));
const appTargetsPath = path.join(output, 'js', 'midi', 'app-targets.js');
let appTargets = await readText(appTargetsPath);
const speedImport = "from '../ui/audio-player/playback-speed.js'";
if (appTargets.split(speedImport).length - 1 !== 1) {
  throw new Error('Expected one controller playback-speed utility import');
}
await writeFile(appTargetsPath, appTargets.replace(speedImport, "from './playback-speed.js'"), 'utf8');
const controllerDialogPath = path.join(output, 'js', 'midi', 'midi-mapping-dialog.js');
let controllerDialog = await readText(controllerDialogPath);
const appChoices = 'for (const param of Object.keys(APP_TARGETS)) {';
if (controllerDialog.split(appChoices).length - 1 !== 1) {
  throw new Error('Expected one controller application target choice list');
}
controllerDialog = controllerDialog.replace(appChoices,
  "for (const param of ['masterBypass', 'abToggle', 'preset']) {");
await writeFile(controllerDialogPath, controllerDialog, 'utf8');

// The Visualizer and D-pad navigation use pure helpers shared with the library UI.
await cp(path.join(source, 'js', 'ui', 'library', 'library-view-shared.js'),
         path.join(output, 'js', 'ui', 'visualizer-shared.js'));
const viewportImport = "from '../ui/library/library-view-shared.js'";
if (visualizerEditor.split(viewportImport).length - 1 !== 1) {
  throw new Error('Expected one Visualizer viewport helper import');
}
await writeFile(visualizerEditorPath,
  visualizerEditor.replace(viewportImport, "from '../ui/visualizer-shared.js'"), 'utf8');
const dpadPath = path.join(output, 'js', 'ui', 'dpad-navigation.js');
const dpad = await readText(dpadPath);
const dpadImport = "from './library/library-view-shared.js'";
if (dpad.split(dpadImport).length !== 2) throw new Error('Expected one D-pad editing target helper import');
await writeFile(dpadPath, dpad.replace(dpadImport, "from './visualizer-shared.js'"), 'utf8');

const pipelineManagerPath = path.join(output, 'js', 'ui', 'pipeline-manager.js');
let pipelineManager = await readText(pipelineManagerPath);
const fileProcessorImport = `import { FileProcessor } from './pipeline/file-processor.js';\n`;
const fileProcessorConstruction = `        this.fileProcessor = enableFileProcessing ? new FileProcessor(this) : null;`;
const droppedAudioMethod = `    /**
     * Process dropped audio files
     * Delegates to FileProcessor
     * @param {File[]} files - Array of audio files to process
     */
    async processDroppedAudioFiles(files) {
        await this.fileProcessor.processDroppedAudioFiles(files);
    }`;
if (!pipelineManager.includes(fileProcessorImport) ||
    !pipelineManager.includes(fileProcessorConstruction) ||
    !pipelineManager.includes(droppedAudioMethod)) {
  throw new Error('Unable to locate the offline file-processing UI integration');
}
pipelineManager = pipelineManager
  .replace(fileProcessorImport, '')
  .replace(fileProcessorConstruction, '        this.fileProcessor = null;')
  .replace(droppedAudioMethod, '    async processDroppedAudioFiles() {}');
await writeFile(pipelineManagerPath, pipelineManager, 'utf8');

const uiManagerPath = path.join(output, 'js', 'ui-manager.js');
let uiManager = await readText(uiManagerPath);
const networkMusicInitializer = '            void this.initializeNetworkMusic();\n';
const networkMusicMethod = /    async initializeNetworkMusic\(\) \{[\s\S]*?\n    \}\n/;
if (uiManager.split(networkMusicInitializer).length !== 2 || !networkMusicMethod.test(uiManager)) {
  throw new Error('Unable to locate the excluded network music initialization');
}
uiManager = uiManager.replace(networkMusicInitializer, '').replace(networkMusicMethod, '');
await rm(path.join(output, 'js', 'network-music'), { recursive: true, force: true });
// Both the picker and the settings panel query this bridge. The plug-in has
// no network output, and the mobile transport imports the excluded UPnP stack.
await writeFile(path.join(output, 'js', 'android', 'network-output.js'),
  'export function getNetworkOutputBridge() { return null; }\n', 'utf8');
await rm(path.join(output, 'js', 'electron', 'networkOutputIntegration.js'));
const browserImport = "import { BrowserView } from './browser/browser-view.js';\n";
const browserProvider = /    showBrowserView\(\) \{[\s\S]*?\n    \}\n(?=\n    updateViewSwitchButtons)/;
if (uiManager.split(browserImport).length !== 2 || !browserProvider.test(uiManager)) {
  throw new Error('Unable to locate the excluded desktop Browser integration');
}
uiManager = uiManager.replace(browserImport, '')
  .replace(browserProvider, '    showBrowserView() { return Promise.resolve(false); }\n');
const pipelineManagerConstruction = `        this.pipelineManager = new PipelineManager(audioManager, pluginManager, this.expandedPlugins, this.pluginListManager);`;
if (uiManager.split(pipelineManagerConstruction).length - 1 !== 1) {
  throw new Error('Unable to locate the PipelineManager construction');
}
uiManager = uiManager.replace(pipelineManagerConstruction,
  `        this.pipelineManager = new PipelineManager(audioManager, pluginManager, this.expandedPlugins, this.pluginListManager, { enableFileProcessing: false });`);
const pipelinePerformanceRefresh = `        this.updatePipelineCpuUsage(this.pipelineCpuAveragePercent);`;
if (uiManager.split(pipelinePerformanceRefresh).length - 1 !== 1) {
  throw new Error('Unable to locate the pipeline performance status refresh');
}
uiManager = uiManager.replace(pipelinePerformanceRefresh, `        this.updatePipelineCpuUsage(
            this.audioManager?.pipelineCpuAveragePercent ?? this.pipelineCpuAveragePercent
        );`);
for (const [original, localized] of [
  ['this.pipelineLatency.textContent = `Total Delay: ${normalizedSamples} samples`;',
    "this.pipelineLatency.textContent = this.t('ui.pipelineLatency', { samples: normalizedSamples });"],
  ['const label = `CPU: Avg ${averageLabel}%`;',
    "const label = this.t('ui.pipelineCpuUsage', { average: averageLabel });"],
  ["message.textContent = 'Drag effects here to build your effect pipeline';",
    "message.textContent = this.t('ui.dragPluginsHere');"]
]) {
  if (uiManager.split(original).length !== 2) throw new Error(`Unable to locate the effect label: ${original}`);
  uiManager = uiManager.replace(original, localized);
}
const pipelineAnalyzerInitialization = `        this.initPipelineAnalyzerBootstrap();
        this.initPipelineAnalyzerMenuIntegration();`;
if (uiManager.split(pipelineAnalyzerInitialization).length - 1 !== 1) {
  throw new Error('Unable to locate the Pipeline Analyzer initialization');
}
uiManager = uiManager.replace(pipelineAnalyzerInitialization, `        // Pipeline Analyzer replays the JavaScript DSP pipeline in a Web Worker.
        // That is not the VST native DSP path, so the VST build must not expose it
        // or restore a saved open state that starts analysis in the background.
        this.pipelineAnalyzerUI = null;
        this.pipelineAnalyzerController = null;`);

// EffeTune 2.8.0 defers optional features behind module loaders.  The VST
// bundle removes those feature trees, so remove the loaders as well rather
// than leaving dynamic imports that make the deleted modules reachable.
for (const [name, nextName] of [
  ['loadAudioPlayerClass', 'loadLibraryFeatureModules'],
  ['loadLibraryFeatureModules', 'loadWebPlaybackResolvers'],
  ['loadWebPlaybackResolvers', 'loadPipelineAnalyzerModules'],
  ['loadPipelineAnalyzerModules', 'loadDoubleBlindTestClass']
]) {
  const loader = new RegExp(`function ${name}\\(\\) \\{[\\s\\S]*?\\n\\}\\n\\n(?=function ${nextName})`);
  if (!loader.test(uiManager)) {
    throw new Error(`Unable to locate excluded lazy loader: ${name}`);
  }
  uiManager = uiManager.replace(loader, '');
}
const doubleBlindLoader = /function loadDoubleBlindTestClass\(\) \{[\s\S]*?\n\}\n\n(?=function isPipelineAnalyzerStoredOpen)/;
if (!doubleBlindLoader.test(uiManager)) {
  throw new Error('Unable to locate excluded lazy loader: loadDoubleBlindTestClass');
}
uiManager = uiManager.replace(doubleBlindLoader, '');
const uiManagerLibraryConstantsImport =
  `import { normalizeMusicLibraryStartupView } from './library/constants.js';`;
if (!uiManager.includes(uiManagerLibraryConstantsImport)) {
  throw new Error('Unable to locate the UI music-library constants import');
}
uiManager = uiManager.replace(uiManagerLibraryConstantsImport,
  `const normalizeMusicLibraryStartupView = () => 'tracks';`);
const urlReflectionGate = `        this.urlReflectionEnabled = true;`;
if (uiManager.split(urlReflectionGate).length - 1 !== 1) {
  throw new Error('Expected one URL reflection gate in js/ui-manager.js');
}
uiManager = uiManager.replace(urlReflectionGate, `        // The VST WebView has no address bar, and its pipeline is persisted in
        // the plug-in state chunk rather than in localStorage, so reflecting it
        // would only re-encode the whole pipeline on every parameter change.
        this.urlReflectionEnabled = false;`);
for (const excludedImport of [
  "import { getBrowserAPI } from './browser/platform.js';\n",
  "import { isIOSDocumentUri } from './ios/documents.js';\n",
  "import { beginDiagnosticSelection, diagnosticTrackNames } from './diagnostics/diagnostic-log.js';\n",
  "import { readPlaybackSessionMarker, writePlaybackSessionMarker } from './ui/audio-player/playback-session-marker.js';\n",
  "import { LIBRARY_STYLESHEET, PIPELINE_ANALYZER_STYLESHEET } from './utils/app-stylesheets.js';\n",
  "import { getDsdPlaybackErrorKey } from './ui/audio-player/dsd-source.js';\n",
  "import { ARCHIVE_EXTENSIONS } from './library/archive/archive-reader.js';\n",
  "import { SCORE_EXTENSIONS } from './midi/score-file.js';\n",
  "import { attachLyricsFiles, attachArtworkFiles, getLyricsFiles, getArtworkFiles } from './ui/audio-player/lyrics-file-links.js';\n",
  "import { expandArchivePlaybackSelection, isArchivePlaybackInput } from './ui/audio-player/archive-playback-selection.js';\n",
  "import { loadClassicScript, loadStylesheet, waitForStylesheets } from './utils/classic-script-loader.js';\n"
]) {
  if (uiManager.split(excludedImport).length !== 2) throw new Error(`Unable to locate excluded dependency: ${excludedImport}`);
  uiManager = uiManager.replace(excludedImport, '');
}
const musicInitializers = `        this.initOpenMusicButton();
        this.initOpenLibraryButton();
        this.initLibraryRecovery();`;
if (!uiManager.includes(musicInitializers)) {
  throw new Error('Unable to locate the music/library UI initializers');
}
uiManager = uiManager.replace(musicInitializers,
  `        this.initOpenLibraryButton();`);
// The shared initializer owns Effects/Visualizer navigation as well as Library.
const viewNavigationInitializer = /    initOpenLibraryButton\(\) \{[\s\S]*?\n    \}\n/;
if (!viewNavigationInitializer.test(uiManager)) {
  throw new Error('Unable to locate shared view navigation initialization');
}
uiManager = uiManager.replace(viewNavigationInitializer, `    initOpenLibraryButton() {
        this.effectPipelineButton = document.getElementById('effectPipelineButton');
        this.visualizerButton = document.getElementById('visualizerButton');
        this.visualizerButton?.addEventListener('click', () => this.showVisualizerView());
        this.effectPipelineButton?.addEventListener('click', event => {
            this.showEffectPipelineView({ returnFocus: event.currentTarget });
        });
    }
`);
const libraryRecoveryInitialization = `        this.libraryRecoveryApi = window.electronAPI?.libraryRecoveryV1 || null;
        this.libraryRecoveryState = {
            apiVersion: 1,
            status: 'initializing',
            available: false,
            canReset: false
        };`;
if (!uiManager.includes(libraryRecoveryInitialization)) {
  throw new Error('Unable to locate music-library recovery initialization');
}
uiManager = uiManager.replace(libraryRecoveryInitialization, `        this.libraryRecoveryApi = null;
        this.libraryRecoveryState = {
            apiVersion: 1,
            status: 'unavailable',
            available: false,
            canReset: false
        };`);
const libraryRecoveryStyle = /        \/\/ The shell is displayed without loading the library feature modules, so the\n        \/\/ stylesheet they normally pull in has to be requested here as well\.\n        loadStylesheet\(LIBRARY_STYLESHEET\);\n/;
if (!libraryRecoveryStyle.test(uiManager)) throw new Error('Unable to locate the standalone library recovery stylesheet loader');
uiManager = uiManager.replace(libraryRecoveryStyle, '');
const webLibraryRecoveryMethod = /    async ensureWebLibraryRecoveryController\(\) \{[\s\S]*?\n    \}\n\n    deferLibraryStartupView\(initialView\)/;
if (!webLibraryRecoveryMethod.test(uiManager)) {
  throw new Error('Unable to locate current web-library recovery loader');
}
uiManager = uiManager.replace(webLibraryRecoveryMethod,
  `    async ensureWebLibraryRecoveryController() { return null; }

    deferLibraryStartupView(initialView)`);
const libraryManagerMethod = /    async ensureLibraryManager\(options = \{\}\) \{[\s\S]*?\n    \}\n\n    createLibraryManager\(\)/;
if (!libraryManagerMethod.test(uiManager)) {
  throw new Error('Unable to locate current lazy library manager');
}
uiManager = uiManager.replace(libraryManagerMethod,
  `    async ensureLibraryManager() { return null; }

    createLibraryManager()`);
const audioPlayerMethod = /    \/\*\*\n     \* Create audio player for music file playback[\s\S]*?\n    async _createAudioPlayer\([^\n]*\) \{[\s\S]*?\n    \}\n\n(?=    getPlaybackTarget\()/;
if (!audioPlayerMethod.test(uiManager)) {
  throw new Error('Unable to locate audio-player creation and playback session restoration');
}
uiManager = uiManager.replace(audioPlayerMethod,
  '    async createAudioPlayer() { return null; }\n\n');
const webMusicPickerConstants = /^const WEB_MUSIC_FILE_ACCEPT = [\s\S]*?^\}\];\n/m;
const webMusicPicker = /    initOpenMusicButton\(\) \{[\s\S]*?    async expandArchivePlaybackFiles\([^\n]*\) \{[\s\S]*?\n    \}\n\n(?=    \/\*\*\n     \* Initialize music library button)/;
const webMusicPickerPlatform = /function usesIOSFilePicker\(windowRef = window\) \{[\s\S]*?\n\}\n\n/;
const playbackSelectionHelpers = /function fileExtension\(name\) \{[\s\S]*?\nfunction beginPlaybackSelectionDiagnostics\(files\) \{[\s\S]*?\n\}\n\n/;
for (const workflow of [webMusicPickerConstants, webMusicPicker, webMusicPickerPlatform, playbackSelectionHelpers]) {
  if (!workflow.test(uiManager)) throw new Error(`Unable to locate excluded music file selection: ${workflow}`);
  uiManager = uiManager.replace(workflow, '');
}
const libraryShortcut = /\n            if \(\(e\.ctrlKey \|\| e\.metaKey\) && !e\.shiftKey && !e\.altKey && String\(e\.key\)\.toLowerCase\(\) === 'l'\) \{[\s\S]*?\n            \}\n/;
if (!libraryShortcut.test(uiManager)) {
  throw new Error('Unable to locate the music-library keyboard shortcut');
}
uiManager = uiManager.replace(libraryShortcut, '\n');
const doubleBlindImport = `import { DoubleBlindTest } from './ui/double-blind-test/double-blind-test.js';\n`;
if (uiManager.includes(doubleBlindImport)) uiManager = uiManager.replace(doubleBlindImport, '');
const doubleBlindMethods = /    \/\*\*\n     \* Get \(creating on first use\)[\s\S]*?    async getDoubleBlindTest\(\) \{[\s\S]*?\n    \}\n\n    \/\*\* Is the Double Blind Test mode currently open\? \*\/\n    isDoubleBlindActive\(\) \{[\s\S]*?\n    \}/;
if (!doubleBlindMethods.test(uiManager)) {
  throw new Error('Unable to locate Double Blind Test UI methods');
}
uiManager = uiManager.replace(doubleBlindMethods, `    async getDoubleBlindTest() { return null; }

    isDoubleBlindActive() { return false; }`);
const pipelineAnalyzerMethods = /    setPipelineAnalyzerOpen\(open\) \{[\s\S]*?\n    \}\n\n    updateURL\(\)/;
if (!pipelineAnalyzerMethods.test(uiManager)) {
  throw new Error('Unable to locate current Pipeline Analyzer methods');
}
uiManager = uiManager.replace(pipelineAnalyzerMethods, `    setPipelineAnalyzerOpen() { return false; }

    initPipelineAnalyzerBootstrap() {}

    ensurePipelineAnalyzer() { return Promise.resolve(null); }

    isPipelineAnalyzerOpen() { return false; }

    initPipelineAnalyzerMenuIntegration() {}

    disposePipelineAnalyzerIntegration() {}

    updateURL()`);
const languagePreferenceRefresh = `        await this.loadTranslations(targetLocale, requestGeneration);
        return this.userLanguage;`;
if (!uiManager.includes(languagePreferenceRefresh)) {
  throw new Error('Unable to locate the language preference refresh point');
}
uiManager = uiManager.replace(languagePreferenceRefresh,
  `        await this.loadTranslations(targetLocale, requestGeneration);
        if (requestGeneration === this.translationRequestGeneration) {
            this.refreshDynamicLocalizedUI();
        }
        return this.userLanguage;`);
const localizationInitializer = `    /**
     * Initialize localization system
     */
    async initLocalization() {`;
if (!uiManager.includes(localizationInitializer)) {
  throw new Error('Unable to locate the localization initializer');
}
uiManager = uiManager.replace(localizationInitializer, `    refreshDynamicLocalizedUI() {
        const searchManager = this.pluginListManager?.searchManager;
        const currentTab = searchManager?.currentTab || 'effects';
        const searchText = searchManager?.isSearchActive
            ? String(searchManager.searchInput?.value || '')
            : '';

        if (typeof searchManager?.switchToTab === 'function') {
            searchManager.switchToTab(currentTab);
            if (searchText) {
                if (currentTab === 'effects') {
                    searchManager.filterPlugins(searchText);
                } else {
                    searchManager.filterPresets(searchText);
                }
            }
        } else {
            this.pluginListManager?.initPluginList?.();
        }

        this.pipelineManager?.updatePipelineUI?.(true);
        this.refreshRangeFillStyling();
    }

${localizationInitializer}`);
await writeFile(uiManagerPath, uiManager, 'utf8');
await rm(path.join(output, 'js', 'ui', 'double-blind-test'), { recursive: true, force: true });
// The A/B action availability policy is shared with ordinary pipeline actions.
await mkdir(path.join(output, 'js', 'ui', 'double-blind-test'), { recursive: true });
await cp(path.join(source, 'js', 'ui', 'double-blind-test', 'pipeline-availability.js'),
         path.join(output, 'js', 'ui', 'double-blind-test', 'pipeline-availability.js'));
await rm(path.join(output, 'js', 'browser'), { recursive: true, force: true });

const electronIntegrationPath = path.join(output, 'js', 'electron-integration.js');
let electronIntegration = await readText(electronIntegrationPath);
const electronArchiveImport = "import { isArchivePlaybackInput } from './ui/audio-player/archive-playback-selection.js';\n";
const desktopMusicEvents = /    \/\/ Listen for open music file request from main process\n[\s\S]*?(?=    \/\/ Listen for process audio files request)/;
const audioConfigEvent = /    \/\/ Listen for config audio request from main process\n[\s\S]*?\n    \}\);\n/;
const desktopAudioConfiguration = /  \/\*\*\n   \* Get available audio devices\n[\s\S]*?\n  async showAudioConfigDialog\([^\n]*\) \{[\s\S]*?\n  \}\n\n/;
const diagnosticsEvent = /    window\.electronAPI\.onShowDiagnostics\(\(\) => \{[\s\S]*?\n    \}\);\n/;
if (electronIntegration.split(electronArchiveImport).length !== 2) {
  throw new Error('Unable to locate the desktop archive playback import');
}
electronIntegration = electronIntegration.replace(electronArchiveImport, '');
for (const workflow of [desktopMusicEvents, audioConfigEvent, desktopAudioConfiguration, diagnosticsEvent]) {
  if (!workflow.test(electronIntegration)) throw new Error(`Unable to locate excluded desktop integration: ${workflow}`);
  electronIntegration = electronIntegration.replace(workflow, '');
}
const documentationLinkPatch = /  patchDocumentationLinks\(\) \{[\s\S]*?\n  \}\n\n  \/\*\*\n   \* Initialize event listeners/;
if (!documentationLinkPatch.test(electronIntegration)) {
  throw new Error('Unable to locate the Electron documentation-link patch');
}
electronIntegration = electronIntegration.replace(documentationLinkPatch,
  `  patchDocumentationLinks() {}

  /**
   * Initialize event listeners`);
electronIntegration = applyProductBranding(electronIntegration);
await writeFile(electronIntegrationPath, electronIntegration, 'utf8');

const diagnosticsDialogPath = path.join(output, 'js', 'diagnostics', 'diagnostic-dialog.js');
let diagnosticsDialog = await readText(diagnosticsDialogPath);
const diagnosticsPlatform = /^import \{ AndroidDocuments \}[^\n]*\n[\s\S]*?import \{ collectDiagnosticFile \} from '\.\/diagnostic-bundle\.js';\n/;
const diagnosticsFileSave = /async function saveFile\(win, file, androidDocuments\) \{[\s\S]*?\n\}\n\n/;
const diagnosticsOptions = '    win = window, translate = (_, fallback) => fallback, collect = collectDiagnosticFile, androidDocuments';
const diagnosticsDescription = /        element\('p', '', translate\('diagnostics\.intro',[\s\S]*?You can edit it after saving\.'\)\)\);/;
const diagnosticsSave = `                const result = await saveFile(win, file, androidDocuments);
                if (result === 'saved') status.textContent = translate('diagnostics.saved', 'File saved.');
                if (result === 'download') status.textContent = translate('diagnostics.download', 'Download started.');`;
if (!diagnosticsPlatform.test(diagnosticsDialog) || !diagnosticsFileSave.test(diagnosticsDialog) ||
    !diagnosticsDescription.test(diagnosticsDialog) ||
    diagnosticsDialog.split(diagnosticsOptions).length !== 2 || diagnosticsDialog.split(diagnosticsSave).length !== 2) {
  throw new Error('Unable to adapt the standalone diagnostic collection and save workflow');
}
diagnosticsDialog = diagnosticsDialog.replace(diagnosticsPlatform, '').replace(diagnosticsFileSave, '')
  .replace(diagnosticsOptions, '    win = window, translate = (_, fallback) => fallback, collect, save: saveFile')
  .replace(diagnosticsDescription, `        element('p', '', translate('diagnostics.mixwrightIntro',
            'The file contains Mixwright audio settings and processing status. Nothing is sent automatically.')));`)
  .replace(diagnosticsSave, `                if (await saveFile(file) === 'saved') {
                    status.textContent = translate('diagnostics.saved', 'File saved.');
                }`);
for (const [original, replacement] of [
  [`    let refreshTimer;
    const dismiss = () => {`, `    let refreshTimer;
    let dismissed = false;
    const dismiss = () => {
        dismissed = true;
        win.removeEventListener('keydown', handleDialogInput, true);
        win.removeEventListener('paste', handleDialogInput, true);`],
  // Selecting the preview can move focus to the body. Capture before the
  // Visualizer and pipeline handlers, preserving native copy, D-pad navigation and Space routing.
  [`    dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape') dismiss();
        if (event.key === 'Tab' && ((event.shiftKey && doc.activeElement === overview) ||`,
    `    win.addEventListener('keydown', handleDialogInput, true);
    win.addEventListener('paste', handleDialogInput, true);
    function handleDialogInput(event) {
        if (event.key === 'Enter' || event.key?.startsWith('Arrow') ||
            event.key === ' ' || event.key === 'Spacebar') return;
        event.stopImmediatePropagation();
        if (event.key === 'Escape') {
            event.preventDefault();
            dismiss();
        }
        if (event.key === 'Tab' && (!dialog.contains(doc.activeElement) ||
            (event.shiftKey && doc.activeElement === overview) ||`],
  [`    });
    const showFailure = error => {`, `    }
    const showFailure = error => {`],
  ['        const file = await collect(win, translate);', `        const file = await collect(win, translate);
        if (dismissed) return;`],
  ['            if (refreshing) return;', '            if (dismissed || refreshing) return;'],
  ['                if (overview.textContent !== summary) overview.textContent = summary;',
    '                if (!dismissed && overview.textContent !== summary) overview.textContent = summary;'],
  ["            } catch (error) { console.warn('Diagnostic summary refresh:', error); }", `            } catch (error) {
                if (!dismissed) console.warn('Diagnostic summary refresh:', error);
            }`],
  ['\n    } catch (error) { showFailure(error); }\n}', `
    } catch (error) {
        if (dismissed) return;
        console.error('Diagnostic file collection:', error);
        overview.textContent = translate('diagnostics.mixwrightCollectFailed',
            'Diagnostic information could not be collected. Close this dialog and try again.');
    }
}`]
]) {
  if (diagnosticsDialog.split(original).length !== 2) throw new Error('Unable to adapt the diagnostics dialog lifecycle');
  diagnosticsDialog = diagnosticsDialog.replace(original, replacement);
}
await writeFile(diagnosticsDialogPath, diagnosticsDialog, 'utf8');

const stateManagerPath = path.join(output, 'js', 'ui', 'state-manager.js');
let stateManager = await readText(stateManagerPath);
for (const integration of [
  "import { openDiagnosticDialog } from '../diagnostics/diagnostic-dialog.js';\n",
  "        this.roomTuningSettingsButton = document.getElementById('roomTuningSettingsButton');\n",
  "        this.roomTuningSettingsButton?.addEventListener('click', () => this.runMenuAction(() => this.openFeaturePage('features/room-tuning/room-tuning.html')));\n",
  `        if (this.roomTuningSettingsButton) {
            this.roomTuningSettingsButton.textContent = this.translate('menu.settings.roomTuning', 'Room Tuning');
            this.roomTuningSettingsButton.hidden = isElectron;
        }
`,
  "        this.diagnosticsSettingsButton = document.getElementById('diagnosticsSettingsButton');\n",
  "        this.diagnosticsSettingsButton?.addEventListener('click', () => this.runMenuAction(() => this.openDiagnostics()));\n",
  `        if (this.diagnosticsSettingsButton) {
            this.diagnosticsSettingsButton.textContent = this.translate('menu.help.diagnostics', 'Diagnostic Information…');
            this.diagnosticsSettingsButton.hidden = isElectron;
        }
`,
  `    openDiagnostics() {
        return openDiagnosticDialog({ translate: (key, fallback) => this.translate(key, fallback) });
    }

`
]) {
  if (stateManager.split(integration).length !== 2) throw new Error(`Unable to locate standalone menu integration: ${integration}`);
  stateManager = stateManager.replace(integration, '');
}
await writeFile(stateManagerPath, stateManager, 'utf8');

const mobileMenuPath = path.join(output, 'js', 'ui', 'mobile-menu.js');
let mobileMenu = await readText(mobileMenuPath);
for (const action of [
  "            this.panel.appendChild(this.createLocalizedAction('menu.help.diagnostics', 'Diagnostic Information…', () => this.uiManager.stateManager?.openDiagnostics?.()));\n",
  "            this.panel.appendChild(this.createLocalizedAction('menu.settings.roomTuning', 'Room Tuning', () => this.uiManager.stateManager?.openFeaturePage?.('features/room-tuning/room-tuning.html')));\n"
]) {
  if (mobileMenu.split(action).length !== 2) throw new Error(`Unable to locate standalone mobile action: ${action}`);
  mobileMenu = mobileMenu.replace(action, '');
}
await writeFile(mobileMenuPath, mobileMenu, 'utf8');

const mobileNavPath = path.join(output, 'js', 'ui', 'mobile-nav.js');
const mobileNav = await readText(mobileNavPath);
const mobileFeatureReturnImport = "import { featureReturnTab } from '../../features/measurement/return-to-effetune.js';\n";
const mobileFeatureReturn = "featureReturnTab() || (params.get('restorePipeline') === 'transient' ? 'effects' : null)";
if (mobileNav.split(mobileFeatureReturnImport).length !== 2 || mobileNav.split(mobileFeatureReturn).length !== 2) {
  throw new Error('Unable to locate the standalone mobile feature return');
}
await writeFile(mobileNavPath, mobileNav.replace(mobileFeatureReturnImport, '')
  .replace(mobileFeatureReturn, "params.get('restorePipeline') === 'transient' ? 'effects' : null"), 'utf8');

const assetBrowserPath = path.join(output, 'js', 'ui', 'asset-library-browser.js');
let assetBrowser = await readText(assetBrowserPath);
for (const [integration, replacement] of [
  ["import { holdMobileScreenOn, isMobileHost, withMobileScreenOn } from '../mobile/host.js';\n",
    'const holdMobileScreenOn = () => () => {};\nconst withMobileScreenOn = operation => operation();\n'],
  ["import { selectAndroidFolderFiles } from '../android/folder-import.js';\n", ''],
  [`    if (isMobileHost()) {
      await runImport(async options => service.importFiles(await selectAndroidFolderFiles(options), options), true);
      return;
    }
`, '']
]) {
  if (assetBrowser.split(integration).length !== 2) throw new Error('Unable to locate the Android asset folder picker');
  assetBrowser = assetBrowser.replace(integration, replacement);
}
await writeFile(assetBrowserPath, assetBrowser, 'utf8');

for (const relativePath of [
  ['js', 'electron', 'presetIntegration.js'],
  ['js', 'ui', 'pipeline', 'pipeline-ai-dialog.js']
]) {
  const assetPath = path.join(output, ...relativePath);
  const assetSource = await readText(assetPath);
  await writeFile(assetPath, applyProductBranding(assetSource), 'utf8');
}

for (const [relativePath, original, localized] of [
  ['plugin-list-manager.js',
    'effectCountDiv.textContent = `${totalEffects} effects available`;',
    `const key = 'ui.effectsAvailable';
        const translated = window.uiManager?.t?.(key, { count: totalEffects });
        effectCountDiv.textContent = translated && translated !== key ? translated : \`\${totalEffects} effects available\`;`],
  ['plugin-list/search-manager.js',
    `effectCountDiv.textContent = normalizedSearch ?
                \`\${totalVisibleEffects} effects found\` :
                \`\${totalVisibleEffects} effects available\`;`,
    `const key = normalizedSearch ? 'ui.effectsFound' : 'ui.effectsAvailable';
            const translated = window.uiManager?.t?.(key, { count: totalVisibleEffects });
            const fallback = normalizedSearch ? \`\${totalVisibleEffects} effects found\` : \`\${totalVisibleEffects} effects available\`;
            effectCountDiv.textContent = translated && translated !== key ? translated : fallback;`]
]) {
  const assetPath = path.join(output, 'js', 'ui', relativePath);
  const assetSource = await readText(assetPath);
  if (assetSource.split(original).length !== 2) throw new Error(`Unable to locate the effect count in ${relativePath}`);
  await writeFile(assetPath, assetSource.replace(original, localized), 'utf8');
}

const localesPath = path.join(output, 'js', 'locales');
for (const localeFile of await readdir(localesPath)) {
  if (!localeFile.endsWith('.json5')) continue;
  const localePath = path.join(localesPath, localeFile);
  const localeSource = await readText(localePath);
  const language = path.basename(localeFile, '.json5');
  let localized = applyProductBranding(localeSource);
  // Other locales use the supported English workflow until translated here.
  for (const [key, value] of Object.entries(vstTourLocales[language] || vstTourLocales.en)) {
    const field = `${JSON.stringify(key)}:`;
    const expression = new RegExp(`(${field.replaceAll('.', '\\.')}\\s*)"(?:[^"\\\\]|\\\\.)*"`);
    if (!expression.test(localized)) throw new Error(`Unable to adapt tour locale: ${localeFile}: ${key}`);
    localized = localized.replace(expression, (_match, prefix) => prefix + JSON.stringify(value));
  }
  const additions = Object.entries(vstLocaleAdditions[language] || {});
  if (effectLabelLocales[language]) {
    additions.push(...effectLabelKeys.map((key, index) => [key, effectLabelLocales[language][index]]));
  }
  if (additions.length) {
    const closing = localized.match(/\s*}\s*$/);
    if (!closing) throw new Error(`Unable to extend VST locale: ${localeFile}`);
    const fields = additions
      .map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`)
      .join(',\n');
    localized = `${localized.slice(0, closing.index).trimEnd()},\n${fields}\n}\n`;
  }
  await writeFile(localePath, localized, 'utf8');
}

const browserAudioManagerPath = path.join(output, 'js', 'audio-manager.js');
let browserAudioManager = await readText(browserAudioManagerPath);
const replayGainImport = "import { replayGainSettings } from './ui/audio-player/replay-gain.js';\n";
const replayGainPreferences = /    const replayGain = replayGainSettings\(nextPreferences\);\n[\s\S]*?\n    \}\n/;
if (browserAudioManager.split(replayGainImport).length !== 2 || !replayGainPreferences.test(browserAudioManager)) {
  throw new Error('Unable to locate the excluded ReplayGain player preferences');
}
browserAudioManager = browserAudioManager.replace(replayGainImport, '').replace(replayGainPreferences, '')
  .replace('the changed Player settings (Gapless Playback and ReplayGain)', 'the changed gapless playback setting');
const audioEncoderImport = `import { AudioEncoder } from './audio/audio-encoder.js';\n`;
if (browserAudioManager.includes(audioEncoderImport)) {
  browserAudioManager = browserAudioManager.replace(audioEncoderImport, '');
}
const audioEncoderConstruction = `        this.audioEncoder = new AudioEncoder();`;
if (browserAudioManager.includes(audioEncoderConstruction)) {
  browserAudioManager = browserAudioManager.replace(audioEncoderConstruction,
    '        this.audioEncoder = null;');
}
const offlineImport = `import { OfflineProcessor } from './audio/offline-processor.js';\n`;
if (browserAudioManager.includes(offlineImport)) {
  browserAudioManager = browserAudioManager.replace(offlineImport, '');
}
const offlineLoader = /    async _ensureOfflineProcessor\(\) \{[\s\S]*?\n    \}\n/;
if (!offlineLoader.test(browserAudioManager)) {
  throw new Error('Unable to locate current lazy offline processor loader');
}
browserAudioManager = browserAudioManager.replace(offlineLoader,
  `    async _ensureOfflineProcessor() { return null; }
`);
const offlineProcessMethod = /    async processAudioFile\(file, progressCallback = null, outputSettings = null\) \{[\s\S]*?\n    \}\n\n    \/\*\*\n     \* Cancel the current offline audio processing operation/;
if (!offlineProcessMethod.test(browserAudioManager)) {
  throw new Error('Unable to locate current offline processing method');
}
browserAudioManager = browserAudioManager.replace(offlineProcessMethod,
  `    async processAudioFile() { return null; }

    /**
     * Cancel the current offline audio processing operation`);
await writeFile(browserAudioManagerPath, browserAudioManager, 'utf8');

const configIntegrationPath = path.join(output, 'js', 'electron', 'configIntegration.js');
let configIntegration = await readText(configIntegrationPath);
const networkSettingsImport = "import { NetworkMusicSettings } from '../network-music/settings-view.js';\n";
const networkSettingsConstruction = `  const networkSettings = (networkMusicAPI || remoteControlSettings) ? new NetworkMusicSettings({
    root: document.getElementById('config-panel-network'), api: networkMusicAPI ?? {}, remoteSettings: remoteControlSettings, translate: t
  }) : null;
  await networkSettings?.mount();`;
const networkSettingsRefresh = 'await Promise.all([refreshOpenHomeStatus(), refreshAirPlayStatus(), refreshNetworkOutputStatus(), refreshLibrarySharing()]);';
if (configIntegration.split(networkSettingsImport).length !== 2 ||
    configIntegration.split(networkSettingsConstruction).length !== 2 ||
    configIntegration.split(networkSettingsRefresh).length !== 2) {
  throw new Error('Unable to locate excluded network settings dependencies');
}
configIntegration = configIntegration.replace(networkSettingsImport, '')
  .replace(networkSettingsConstruction, '  const networkSettings = null;')
  .replace(networkSettingsRefresh, 'await Promise.all([refreshOpenHomeStatus(), refreshAirPlayStatus()]);');
// These controls use the standalone DLNA transport, which is excluded from the plug-in.
for (const section of [
  /import \{ DLNA_RATES \} from '\.\.\/network-music\/live-protocol\.js';\n/,
  /        <div class="offline-output-row">\n          <label for="network-output-rate"[\s\S]*?\n        <\/div>\n/,
  /        <div class="offline-output-row">\n          <label for="network-output-depth"[\s\S]*?\n        <\/div>\n/,
  /    const rate = document\.getElementById\('network-output-rate'\);[\s\S]*?\n    \}\n/,
  /    const rateLabel = document\.getElementById\('network-output-rate-label'\);[\s\S]*?\n    \}\n/,
  /  document\.getElementById\('network-output-(?:rate|depth)'\)\?\.addEventListener\('change', e =>\n    applyNetworkOutputConfiguration\(\{ (?:sampleRate|bitDepth): Number\(e\.target\.value\) \}\)\);\n/g
]) {
  const matches = configIntegration.match(section);
  if (matches?.length !== (section.global ? 2 : 1)) {
    throw new Error(`Unable to locate excluded DLNA settings: ${section}`);
  }
  configIntegration = configIntegration.replace(section, '');
}
const libraryConfigImport = `import {
  MUSIC_LIBRARY_STARTUP_VIEWS,
  normalizeMusicLibraryStartupView
} from '../library/constants.js';`;
if (!configIntegration.includes(libraryConfigImport)) {
  throw new Error('Unable to locate music-library config constants import');
}
configIntegration = configIntegration.replace(libraryConfigImport,
  `const MUSIC_LIBRARY_STARTUP_VIEWS = Object.freeze(['tracks']);
const normalizeMusicLibraryStartupView = () => 'tracks';`);
const configCategories = 'const categories = Object.keys(categoryPanels);';
const configPanels = '${categories.map(category => `\n          <div class="config-category-panel" id="config-panel-${category}">';
if (configIntegration.split(configCategories).length - 1 !== 1 ||
    configIntegration.split(configPanels).length - 1 !== 1) {
  throw new Error('Unable to locate categorized settings navigation and panels');
}
configIntegration = configIntegration.replace(configCategories,
  "const categories = ['general', 'startup', 'display', 'controllers'];");
// Keep nonselectable panels for upstream initialization and translated control IDs.
configIntegration = configIntegration.replace(configPanels,
  '${Object.keys(categoryPanels).map(category => `\n          <div class="config-category-panel" id="config-panel-${category}" hidden>');
for (const workflow of [
  /import \{ validateRules \} from '\.\.\/browser\/url-rules\.js';\n/,
  /import \{ getBrowserAPI \} from '\.\.\/browser\/platform\.js';\n/,
  /  const browserAPI = getBrowserAPI\(\);\n  const supportsBrowser = [^\n]+\n/,
  /  let defaultBrowserUserAgent = '';\n  if \(browserAPI\?\.getState\) \{[\s\S]*?\n  \}\n/,
  /  let browserRulesDraft = [^\n]+\n  const browserRuleLabels = \[\];\n/,
  /            \$\{supportsBrowser \? `<div class="radio-container">\n              <input type="radio" name="startup-view" id="startup-view-browser"[\s\S]*?\n            <\/div>` : ''\}\n/,
  /    \.\.\.\(supportsBrowser \? \{\n      browser: `[\s\S]*?`,\n    \} : \{\}\),\n/,
  /    for \(const key of \['title', 'help', 'add', 'save', 'cancel'\]\) \{\n      const element = document\.getElementById\(`browser-rules-[\s\S]*?\n    if \(browserResetUserAgentLabel\)[^\n]*\n/,
  /  const browserUserAgent = document\.getElementById\('browser-user-agent'\);[\s\S]*?\n  renderBrowserRules\(\);\n/
]) {
  if (!workflow.test(configIntegration)) throw new Error(`Unable to locate excluded Browser settings: ${workflow}`);
  configIntegration = configIntegration.replace(workflow, '');
}
const startupChoices = "const startupViews = supportsBrowser ? ['effects', 'library', 'visualizer', 'browser'] : ['effects', 'library', 'visualizer'];";
if (!configIntegration.includes(startupChoices)) throw new Error('Unable to locate Browser startup choices');
configIntegration = configIntegration.replace(startupChoices, "const startupViews = ['effects', 'visualizer'];");
await writeFile(configIntegrationPath, configIntegration, 'utf8');

const roomTuningReverbPath = path.join(output, 'plugins', 'reverb', 'room_tuning_reverb.js');
let roomTuningReverb = await readText(roomTuningReverbPath);
// Like the browser extension, Mixwright loads a saved IR through preset state.
// Room selection requires the standalone app's Room Tuning screen and project store.
for (const [original, replacement] of [
  [/        if \(this\._hasPlayback\(\) && !window\.location\.protocol\.endsWith\('-extension:'\)\) \{[\s\S]*?\n        \}\n(?=        const dry =)/, ''],
  [/    _resetRoomSelection\(\) \{[\s\S]*?(?=    _disposeUI\(\) \{)/, ''],
  ['        this._resetRoomSelection?.();\n', ''],
  [/        const busy = state === 'generating' \|\| state === 'preparing';\n        if \(ui\?\.select\) \{[\s\S]*?\n        \}\n/, ''],
  ["        if (error || ui?.failed) parts.push(this._roomError(error || 'roomMissing'));", '        if (error) parts.push(this._roomError(error));'],
  ["const status = error || ui?.failed ? 'error'", "const status = error ? 'error'"],
  [/        else if \(ui\?\.empty\)[^\n]*\n        else if \(ui && !ui\.select && !this\.ir\)[^\n]*/,
    "        else if (ui && !this.ir) parts.push(this._roomError('mixwrightRestore'));"],
  ['return translated && translated !== errorId ? translated : ({',
    `return translated && translated !== errorId ? translated : ({\n            mixwrightRestore: ${JSON.stringify(roomReverbRestoreHint)},`],
  ["status.style.cssText = 'white-space: nowrap; line-height: 1.4em; height: 1.4em; overflow-x: auto; scrollbar-width: none;';",
    "status.style.cssText = 'line-height: 1.4em; overflow-wrap: anywhere;';"]
]) {
  if (original instanceof RegExp ? !original.test(roomTuningReverb) : roomTuningReverb.split(original).length !== 2) {
    throw new Error(`Unable to locate the Room Tuning Reverb UI: ${original}`);
  }
  roomTuningReverb = roomTuningReverb.replace(original, replacement);
}
await writeFile(roomTuningReverbPath, roomTuningReverb, 'utf8');

// Preserve wider layouts from standalone presets, but never design or stage
// their filters for the eight-channel VST engine.
const speakerPath = path.join(output, 'plugins', 'spatial', 'speaker_virtualizer.js');
let speaker = await readText(speakerPath);
const layoutSelect = "this.createSelectControl('Layout', layoutOptions, this.ly, value => this._setLayoutFromUI(value), 'ly')";
for (const [original, replacement] of [
  [`        speakerControls.append(
            ${layoutSelect},`, `        const layoutControl = ${layoutSelect};
        for (const option of layoutControl.querySelectorAll('option')) {
            option.disabled = SPEAKER_VIRTUALIZER_LAYOUTS[option.value].length > 8;
        }
        speakerControls.append(
            layoutControl,`],
  ['return this._designGeneration === generation &&', 'return this._layoutRouting().lc <= 8 && this._designGeneration === generation &&'],
  ['? `Speaker Virtualizer is bypassed. Set Output Channels to at least ${required} in Audio Configuration for this Layout.`',
    `? required > 8
                ? 'Speaker Virtualizer is bypassed. Choose a layout with at most 8 channels.'
                : 'Speaker Virtualizer is bypassed. Choose a smaller layout or use a wider track in your DAW.'`]
]) {
  if (speaker.split(original).length !== 2) throw new Error(`Unable to adapt Speaker Virtualizer: ${original}`);
  speaker = speaker.replace(original, replacement);
}
await writeFile(speakerPath, speaker, 'utf8');

const clipboardPath = path.join(output, 'js', 'ui', 'pipeline', 'clipboard-manager.js');
let clipboard = await readText(clipboardPath);
const doubleBlindPaste = /\n                    \/\/ A Double Blind Test share URL[\s\S]*?\n                    }\n\n                    \/\/ Ignore all pipeline pasting while the Double Blind Test is open\.[\s\S]*?\n                    }\n/;
if (!doubleBlindPaste.test(clipboard)) {
  throw new Error('Unable to locate Double Blind Test clipboard branches');
}
clipboard = clipboard.replace(doubleBlindPaste, '\n');
await writeFile(clipboardPath, clipboard, 'utf8');

const columnsPath = path.join(output, 'js', 'ui', 'pipeline', 'pipeline-column-manager.js');
let columns = await readText(columnsPath);
const saveColumns = `            getSettingsStorage().setItem('pipelineColumns', columns);`;
if (!columns.includes(saveColumns)) {
  throw new Error('Unable to locate column preference persistence');
}
columns = columns.replace(saveColumns, `${saveColumns}
            if (window.electronIntegration?.saveConfig) {
                void window.electronIntegration.saveConfig({ columns });
            }`);
await writeFile(columnsPath, columns, 'utf8');
await rm(path.join(output, 'js', 'library'), { recursive: true, force: true });
// Imported layouts may contain lyrics. Retain the pure renderer dependencies,
// while the music player and its file association workflow remain excluded.
await mkdir(path.join(output, 'js', 'library', 'metadata'), { recursive: true });
for (const helper of ['lyrics.js', 'text-encoding.js']) {
  await cp(path.join(source, 'js', 'library', 'metadata', helper),
           path.join(output, 'js', 'library', 'metadata', helper));
}
await rm(path.join(output, 'js', 'ui', 'library'), { recursive: true, force: true });
await rm(path.join(output, 'js', 'ui', 'audio-player'), { recursive: true, force: true });
await rm(path.join(output, 'js', 'ui', 'audio-player.js'), { force: true });
await rm(path.join(output, 'js', 'pipeline-analyzer'), { recursive: true, force: true });
await rm(path.join(output, 'js', 'ui', 'pipeline', 'file-processor.js'), { force: true });
await rm(path.join(output, 'js', 'audio', 'offline-processor.js'), { force: true });
await rm(path.join(output, 'js', 'audio', 'dsd'), { recursive: true, force: true });
// Keep the live MIDI state and sampler helpers, without the standalone score player.
for (const file of [
  'android/player-context.js', 'audio/midi-offline.js', 'midi/musicxml-parser.js',
  'midi/score-file.js', 'midi/score-worker.js', 'midi/smf-parser.js', 'midi/smf-worker.js'
]) {
  await rm(path.join(output, 'js', file), { force: true });
}
const streamedBankPath = path.join(output, 'js', 'sfz', 'streamed-bank.js');
let streamedBank = await readText(streamedBankPath);
const residentRanges = `    const ranges = storage ? sfzResidentRanges(parsed.regions, samples, storage.mandatory)
      : new Map(paths.map(path => [path, []]));
    if (!storage) for (const path of new Set([...oscillators.samples.keys(), ...effectSamplePaths(parsed.effects)]))
      ranges.get(path)?.push([0, samples.get(path).frames]);`;
const buildStreamedBank = `  const build = async (context, budget = maxBytes, estimate = estimateEffectBytes, previous = null) => {`;
const requiredPages = `    const required = [];
    for (const [sample, path] of paths.entries()) for (const [first, end] of ranges.get(path))
      for (let pageIndex = Math.floor(first / 4096); pageIndex <= Math.floor((end - 1) / 4096); pageIndex++)
        required.push(Object.freeze({ sample, pageIndex }));
    const minimum = storage ? maximumPlan.minimumSlots : required.length + 1;`;
const providerPreload = '        await provider.preload(required);';
const providerReady = '    descriptor.materializeForContext = async function(context, nextBudget, nextEstimate) {';
for (const pattern of [residentRanges, buildStreamedBank, requiredPages, providerPreload, providerReady]) {
  if (streamedBank.split(pattern).length !== 2) throw new Error('Unable to configure a fully resident native instrument');
}
streamedBank = streamedBank.replace(residentRanges, `    const ranges = storage ? sfzResidentRanges(parsed.regions, samples, new Set(paths))
      : new Map(paths.map(path => [path, [[0, samples.get(path).frames]]]));`)
  .replace(buildStreamedBank, `  // The native host retains decoded PCM for topology and audio-configuration changes.
  const replayBytes = factory.samples.reduce((total, sample) => total + sample.frames * sample.channels * 4, 0);
${buildStreamedBank}
    budget -= replayBytes;
    if (budget < 1) throw sfzError('too-large', 'The instrument exceeds the SoundFont memory limit.');`)
  .replace(requiredPages, `    const required = factory.samples.reduce((count, sample) => count + Math.ceil(sample.frames / 4096), 0);
    const minimum = storage ? maximumPlan.minimumSlots : required + 1;`)
  .replace(providerPreload, '        // Mixwright prepares the full resident bank before native commit.')
  .replace(buildStreamedBank, `  // Reuse upstream's validated PCM offsets and source revision for native SF2 reads.
  let nativeSf2 = null;
  if (parsed.modulation?.format === 'sf2' && paths.every(path => readers.has(path))) {
    const sources = await Promise.all(paths.map(path => readers.get(path)));
    const source = sources[0]?.rangeSource;
    if (source?.kind === 'protected' && /\\.sf2$/i.test(source.relativePath) && sources.every(reader =>
      reader.pcm?.format === 'sf2-pcm' && reader.rangeSource === source)) {
      nativeSf2 = {
        id: source.bankId, relativePath: source.relativePath, revision: source.revision,
        samples: sources.map(({ pcm }) => [pcm.dataOffset, pcm.frames, pcm.lowByteOffset])
      };
    }
  }
${buildStreamedBank}`)
  .replace(providerReady, `    // Runtime factories survive PluginBase asset replay.
    if (nativeSf2) descriptor.sampleProviderFactory.nativeSf2 = nativeSf2;
${providerReady}`);
await writeFile(streamedBankPath, streamedBank, 'utf8');
await writeFile(path.join(output, '.stamp'), `${productName} WebView assets\n`, 'utf8');
