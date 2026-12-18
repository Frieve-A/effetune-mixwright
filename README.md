# EffeTune Mixwright

EffeTune Mixwright brings EffeTune's C++ DSP engine and desktop interface to DAWs. It is available as VST® 3 on Windows x64 and as VST 3 and Audio Unit (AUv2) on macOS arm64 and x86_64. The plug-in handles one to eight audio channels and supports five-bus processing pipelines, a WebView interface, A/B state management, telemetry, and 1×, 2×, 4×, and 8× oversampling.

- **Download:** [GitHub Releases](https://github.com/Frieve-A/effetune-mixwright/releases)
- **Upstream:** [EffeTune](https://github.com/Frieve-A/effetune)

## Installation

Extract the archive for your platform and copy the complete bundle for your
DAW's plug-in format to its plug-in folder. The macOS Universal archive includes
both bundles, and either bundle provides the effect and the instrument.

| Platform and format | Bundle | Installation folder |
| --- | --- | --- |
| Windows VST3 | `EffeTune Mixwright.vst3` | `C:\Program Files\Common Files\VST3` |
| macOS VST3 | `EffeTune Mixwright.vst3` | `~/Library/Audio/Plug-Ins/VST3` |
| macOS Audio Unit | `EffeTune Mixwright.component` | `~/Library/Audio/Plug-Ins/Components` |

Restart the DAW or rescan plug-ins after installation. Keep the same plug-in
format installed when reopening existing projects.

## SoundFont Instrument

Insert **EffeTune Mixwright Instrument** on a DAW instrument track. New instances
start with just SoundFont Player. Choose an SF2, SF3, or SFZ instrument in the
player, then send MIDI from a track or keyboard. Mixwright prepares the required
samples within its instrument memory budget so playback can continue with the
editor closed, including during a DAW render. If an instrument exceeds the
budget, choose a smaller one. The plug-in saves a reference to the original
instrument files; keep them in place when reopening a project.

The existing **EffeTune Mixwright** audio effect retains its plug-in identity
and audio inputs. It can also receive MIDI when the host routes MIDI to effects.
The DAW supplies the audio input, so the Mixwright editor needs no microphone
permission.

Live DAW MIDI can drive the Visualizer's Notes, Drums, Guitar, MIDI Mixer, and
MIDI Event List. When the host supplies tempo and musical position, the
Rhythm Analyzer effect and Visualizer beat timing can use the DAW beat grid.
The DAW project stores
each SoundFont Player channel's program and its current volume, pan, expression,
reverb and chorus, including changes received over MIDI. Mixwright restores
these values after the instrument loads. Mute and solo are session controls.

Open **Settings → Diagnostic Information** to preview or save Mixwright's
audio settings, latency, CPU usage, and most recent processing failure.

## Requirements

- Git (Windows users must run `git config --global core.longpaths true`)
- CMake 3.24 or later, Ninja, Node.js 22 or later, and Python 3.10 or later
- Windows: Visual Studio 2022 Build Tools with the **Desktop development with C++** workload, plus the WebView2 Runtime
- macOS: A current version of Xcode and its Command Line Tools

Windows x64 Release builds use AVX2 and FMA for the native DSP and resampler. For CPUs without AVX2 or FMA, build with `-DEFFETUNE_ENABLE_AVX2=OFF` to use baseline x64 DSP and the SSE2 resampler.

## Clone and Build

```sh
git clone --recursive <repository-url> effetune-vst
cd effetune-vst
cmake --preset windows-release
cmake --build --preset windows-release
ctest --preset windows-release
```

On Windows, run these commands from the x64 Native Tools Command Prompt for VS 2022. On macOS, replace the preset name with `mac-release`.

The main build artifacts are:

- VST3: `build/windows-release/VST3/Release/EffeTune Mixwright.vst3`
- Headless host: `build/windows-release/src/tools/effetune-headless.exe`
- WebView assets: `build/windows-release/webview-assets`

The macOS Release preset builds `build/mac-release/VST3/Release/EffeTune Mixwright.vst3`
and `build/mac-release/AU/Release/EffeTune Mixwright.component`.

## Keyboard Shortcuts

Space is passed to the host unless a focused control needs it or the UI handles
it, such as the Visualizer's Space+drag hand tool. Browser page scrolling remains
suppressed. Holding Space sends a single press to the host, followed by its
release, so key repeat does not repeatedly toggle playback. Text entry, control
activation, composition, and Ctrl/Alt/Meta shortcuts retain their UI behavior.

## Audio Unit Editor Size

Drag the handle in the bottom-right corner of the Mixwright Audio Unit editor to
resize it. The DAW receives the editor's new size and manages the surrounding
plug-in window.

## Windows Editor Startup

WebView resources retain extended path prefixes and use native path separators,
including when the host loads the module through a `\\?\` path.
WebView2 creation failures show `EFFETUNE-UI-RUNTIME` with installation or repair
guidance. `EFFETUNE-UI-TIMEOUT` indicates an operation that did not finish within
the editor's startup deadline; it does not imply that a browser process started.
Detailed creation errors go to the Windows debugger output.

Windows configuration generates a narrowly adapted CHOC WebView header with
creation-error callbacks using [tools/build-choc-webview-header.mjs](tools/build-choc-webview-header.mjs).
The pinned CHOC source, license, and version metadata remain intact. The generator
rejects unexpected changes to the construction code when the dependency is updated.

## Visualizer and Saved Data

Use the **Visualizer** header button to view and edit analyzer layouts fed by the
native pipeline output. The **Effect Pipeline** button returns to effect editing.
Visualizer presets and imported images use the plug-in WebView's local storage.
The music player, music library, and network music remain outside the plug-in interface.
Upstream's LAN remote control is unavailable in Mixwright.
The first-run tour explains DAW audio input and the supported views; reopen it
with **Settings → Take the tour**. **Settings → Help** opens the guide.
Visualizer supports Custom Analog Meter detectors and dials, plus per-item
**Edge Fade** masks. Counter items and the Counter Gallery presets display the
host's project time, including stopped positions, seeks, and loops. They use the
host sample rate regardless of oversampling; clicking a Counter does not reset
it. The displayed position is compensated for the plug-in's processing latency
(the currently audible position), so it reads slightly behind raw project time
when the pipeline has latency. Negative project positions, and positions inside
the first latency interval, display as zero. A host that supplies no process
context displays zero until it provides a position.
The desktop Browser and Video playback remain outside the plug-in interface.
The add-item menu omits Video, Playback Control, Seek Bar, and Track
Information. Lyrics items and the bundled Lyric Stage preset can receive lyrics
through the VST3 host message `EffeTune.NowPlayingLyrics`
described in [docs/host-lyrics.md](docs/host-lyrics.md). Without host-supplied
lyrics, a Lyrics item stays empty.
Saved or imported Video items retain their layout data, with playback unavailable.
Imported Playback Control, Seek Bar, and Track Information items also retain their layout data.
Effect parameter locks and collapsed panels are saved with the host's plug-in
state, A/B pipelines, presets, and undo history.

Use **Settings → Configuration → Controllers** to open controller mapping settings.
Controller mappings can toggle master bypass, switch A/B, and step through saved
presets. Player transport controls are omitted from the mapping choices.

**Configuration → General** includes the upstream language and theme choices.
It also selects sine or bandpass noise for frequency audition and the SFZ bank
size limit (64, 128, 256, 512, or 1024 MiB; 256 MiB by default).
**Startup** selects the Effect Pipeline or Visualizer view when the editor opens;
Visualizer can also start expanded. The pipeline itself continues to come from
the host's plug-in state.
**Display** selects instantaneous or Peak Hold spectra for per-effect Spectrum
Overlays, automatic or manual pipeline columns, and Visualizer HDR rendering.
Automatic columns adapt to the editor width while retaining the saved manual
count. These preferences are saved in the Mixwright UI configuration or, for HDR,
the Visualizer's local storage.

**Settings → Backup / Restore** transfers saved pipeline, effect and Visualizer
presets, impulse responses and measurements in an `.effetune_backup` archive.
Choose a destination in the native save dialog; restoration previews the selected
items before writing them. Archive creation is limited to 256 MB. Native export
stages the archive and replaces the chosen file only after all chunks arrive.

The pinned upstream uses Normal PCM transport for per-effect Spectrum Overlays.
When built against upstream's native Spectrum Tap API, Mixwright uses the shared
Normal/HQ analyzer in After/Compare modes and exposes the HQ quality setting.
Availability depends on the analyzer accepting the engine's oversampled rate;
unsupported capture rates disable spectrum analysis without interrupting audio.
The bridge also publishes capture generations, positions, analysis window age and
remaining tap delay. Visual synchronization is not enabled yet: mapping these
positions to the host output clock, applying additional audio output delay and
reporting that applied delay to the host are still required. Visualizer analyzer
sources have their own analysis settings.

SoundFont Player and SoundFont Note Player read instruments and samples from
their original files. Older projects that reference SFZ Note Player still load
the same effect under its new name. Open **SoundFont Library…**, choose
**Import files…** for selected instruments or
**Import folder…** to register a folder, then **Load** an instrument. Search,
filename/recent-import sorting, metadata badges, and bulk deletion are available.
ARIA `.bank.xml` definitions alongside the instruments are used during preparation.
File and folder references persist locally; the source files must
remain available, and moving or deleting them makes the instrument unavailable
until you import it again. **Delete** removes the local library reference and
leaves the source files in place. Projects store local instrument references, so
choose the instrument again when opening a project on another machine. The
configured limit applies to each bank's preparation and decoded sample data,
with a native sample asset budget of 1 GiB. SF3 decoding also requires Vorbis
support in the host WebView. Impulse-response
assets retain their separate 32 MiB per-asset and 128 MiB total budgets.

When an active Notes analyzer and SoundFont Note Player read the same input with matching
note ranges, Mixwright reuses their note analysis where routing and timing allow it.
Changing the input, note range or an intervening audio effect restores independent
SFZ analysis.

## Timing and effect compatibility

**Swing** follows the DAW's tempo and quarter-note position during playback.
The bar start anchors the grid when the host supplies it. Without a usable
host clock, Swing uses a preceding Rhythm Analyzer on the same signal
(40–240 BPM, click off) or detects beats from its own input. Swing adds
280 ms of processing latency. Leave up to 260 ms more for the last shifted
notes when exporting.

**Mode Swap** switches between major and minor. **Speaker Virtualizer**
simulates stereo speakers on headphones. Select a stereo pair for Speaker
Virtualizer and **Room Tuning Reverb**. To use a saved room, generate its
impulse response in EffeTune and save the preset. In Mixwright, use
**Settings → Backup / Restore** to transfer the preset and its impulse response,
then load the preset. Room design and impulse generation run in EffeTune.

Sample-rate limits apply to the DAW rate multiplied by **Upsampling Factor**.
If an effect reports an unsupported rate, lower that factor. For example,
at 48 kHz, use 4× or less for Swing and Speaker Virtualizer (up to 192 kHz).
Mode Swap also supports 352.8 and 384 kHz.

Existing DAW automation lanes retain the original Just Intonation modes
(Major and Minor) and Cassette Artifacts Wow/Flutter range (0–1%).
New bindings also support Auto mode and Wow/Flutter up to 3%.

## Measurement-Based Correction

EffeTune's desktop app and Mixwright's WebView use separate browser-storage profiles and origins.
To reuse a measurement, export the original, uncorrected measurement as JSON from EffeTune,
open Room EQ in EffeTune Mixwright, and choose **Import...** beside the measurement list.
The imported copy receives a new local identifier and stays available in the same Mixwright WebView
profile. Select it and choose **Delete** to remove the local copy and its stored impulse responses
after confirmation. Effects that reference the deleted copy in the current A/B pipelines clear
the selection and return to bypass.

Enable **Include impulse responses in measurement JSON exports** before exporting when Room EQ's
phase-correction mode needs impulse-response data. Minimum- and linear-phase magnitude correction
can use exports without impulse responses. Import is limited to explicitly selected JSON files of
at most 128 MB.

For **Distortion Correction**, perform or recheck the speaker distortion measurement in the
EffeTune desktop app and export the result as JSON. In Mixwright, add Distortion Correction and
choose **Import...** beside its measurement list. The effect selects the imported speaker model.

For **Headphone EQ**, search the official AutoEQ catalog, paste an official AutoEQ link, or use
**Load Measurement** and **Load Target** to open CSV or text files. To use a measurement from
another site, download the file first and open it with **Load Measurement**.
Use **Add Measurement** to combine files, then choose **Load Target** on any row missing a
target so all measurements contribute equally to the correction.

## Headless Processing

```sh
build/windows-release/src/tools/effetune-headless.exe \
  --input input.wav --output output.wav --gain-db -6
```

The headless host processes WAV files through a fixed Volume pipeline backed by EffeTune's native DSP engine. Audio is processed in blocks of at most 128 frames. Run the executable with `--help` to list all available options.

## Verification

The standard `ctest` suite exercises the upstream DSP, the VST wrapper, state and bridge handling, resampler behavior, UI assets, WebView loading, and the Steinberg Validator. To compare every golden test vector against both the JavaScript and native DSP implementations, run:

```sh
node external/effetune/tools/dsp-parity/run.mjs --native \
  --native-runner ../../build/windows-release/external/effetune/dsp/effetune-dsp-parity-runner.exe
```

The relative path passed to `--native-runner` is resolved from `external/effetune`.

On macOS, use `auval` to validate the installed Audio Unit effect, MIDI-controlled effect, and instrument. Select the MIDI-controlled effect when routing MIDI to an audio effect track.

```sh
auval -v aufx Mxwr Frve
auval -v aumf Mxwr Frve
auval -v aumu Mxwi Frve
```

To check unpublished upstream changes without editing the submodule, configure a
separate local build with an explicit source directory:

```sh
cmake --preset windows-release -B build/spectrum-preview \
  -DEFFETUNE_UPSTREAM_SOURCE_DIR=D:/program/proto/effetune
cmake --build build/spectrum-preview --parallel 2
ctest --test-dir build/spectrum-preview --output-on-failure --parallel 2 --timeout 1800
```

The override supplies both shared DSP and WebView sources. Shipping presets still
default to the pinned submodule. Native Spectrum Tap builds can additionally run
`node D:/program/proto/effetune/tools/verify-spectrum-tap.mjs build/spectrum-preview/external/effetune/dsp/effetune_dsp_spectrum_tap_tests.exe`
to verify Normal/HQ parity with the browser.

Latency-changing parameter and asset updates are serviced while audio callbacks continue,
whether transport is playing or stopped. The audio owner captures the current pipeline;
the control service prepares compensation and bypass storage; a later audio-block boundary
applies the matching wet plan, bypass delay, and host latency together. Stale preparations
are recaptured, and allocation failures retain the applied plan with a deferred diagnostic
and bounded retry. Retired storage is reclaimed only by the control service. Host latency
notifications remain debounced and describe applied, not merely prepared, compensation.
Retiming preserves available recent delay history, but does not guarantee click-free
changes or recover samples older than the previous delay capacity.

To benchmark the resampler in a Release build, run `build/windows-release/src/tools/effetune-resampler-bench.exe`.

pluginval at strictness level 10, compatibility testing in target DAWs, testing on physical macOS hardware, code signing, and notarization are separate release-QA steps.

## License

Every distribution must include [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).

The notices include JSZip's bundled lie, immediate, setImmediate, and pako
components, including the zlib-derived source notices. The bundle and the
interface's third-party notices viewer contain the same complete text.

VST is a registered trademark of Steinberg Media Technologies GmbH.
