import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

// Test sources with an independent CTest entry. Shared fixtures, CMake, and
// unrecognized paths require the full suite.
const common = new Map([
  ['tests/audio/resampler_tests.cpp', 'effetune_resampler_tests'],
  ['tests/esm/vst-audio-manager.test.mjs', 'effetune_vst_audio_manager_tests'],
  ['tests/esm/vst-upstream-ui.test.mjs', 'effetune_vst_upstream_ui_tests'],
  ['tests/unit/automation_binding_tests.cpp', 'effetune_automation_binding_tests'],
  ['tests/unit/automation_parameter_bank_tests.cpp', 'effetune_automation_parameter_bank_tests'],
  ['tests/unit/automation_scheduler_tests.cpp', 'effetune_automation_scheduler_tests'],
  ['tests/unit/engine_batch_tests.cpp', 'effetune_engine_batch_tests'],
  ['tests/unit/engine_tests.cpp', 'effetune_vst_unit_tests'],
  ['tests/unit/file_exchange_tests.cpp', 'effetune_file_exchange_tests'],
  ['tests/unit/sfz_library_tests.cpp', 'effetune_sfz_library_tests'],
  ['tests/unit/upstream_integration_tests.cpp', 'effetune_upstream_integration_tests'],
]);
const windows = new Map([
  ['tests/unit/now_playing_metadata_tests.cpp', 'effetune_now_playing_metadata_tests'],
  ['tests/unit/plugin_processing_lifecycle_tests.cpp', 'effetune_plugin_processing_lifecycle_tests'],
  ['tests/unit/plugin_view_scaling_tests.cpp', 'effetune_plugin_view_scaling_tests'],
  ['tests/webview/run-smoke.mjs', 'effetune_webview_smoke'],
  ['tests/webview/webview_initialisation_tests.cpp', 'effetune_webview_initialisation_tests'],
  ['tests/webview/webview_loader_fixture.cpp', 'effetune_webview_initialisation_tests'],
  ['tests/webview/webview_loader_fixture.def', 'effetune_webview_initialisation_tests'],
  ['tests/webview/webview_smoke.cpp', 'effetune_webview_smoke'],
]);
const macos = new Map([
  ['tests/audio/au_smoke.mm', 'effetune_au_smoke'],
  ['tests/cmake/verify_macos_bundle_info.cmake', 'effetune_macos_bundle_info'],
]);

function selectTests(base) {
  if (!/^[0-9a-f]{40}$/.test(base) || /^0+$/.test(base)) return null;

  try {
    const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git(['merge-base', '--is-ancestor', base, 'HEAD']);
    const paths = git(['diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--'])
      .split('\0').filter(Boolean);
    if (paths.length === 0 || paths.some(path => !common.has(path) && !windows.has(path) && !macos.has(path))) {
      return null;
    }

    // A failed, cancelled, or unverified baseline may have outstanding checks.
    const runs = execFileSync('gh', [
      'run', 'list', '--workflow', 'build.yml', '--event', 'push', '--commit', base,
      '--status', 'success', '--limit', '1', '--json', 'headSha',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (!JSON.parse(runs).some(run => run.headSha === base)) return null;

    const filter = platform => {
      const tests = new Set(paths.map(path => common.get(path) ?? platform.get(path)).filter(Boolean));
      return tests.size ? `^(${[...tests].join('|')})$` : '';
    };
    return { windows: filter(windows), macos: filter(macos) };
  } catch {
    console.warn('Could not verify the CI baseline. Running the full suite.');
    return null;
  }
}

const scope = selectTests(process.argv[2] ?? '');
appendFileSync(process.env.GITHUB_OUTPUT, [
  `full=${scope === null}`,
  `windows=${scope?.windows ?? ''}`,
  `macos=${scope?.macos ?? ''}`,
  '',
].join('\n'));
if (scope) {
  console.log('Running the changed tests against a verified baseline.', scope);
} else {
  console.log('Running full validation.');
}
