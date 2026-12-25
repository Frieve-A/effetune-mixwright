#include "bridge/webview_host.h"
#include "bridge/sfz_library.h"
#include "plugin/editor_size.h"
#include "choc/memory/choc_Base64.h"
#include "choc/text/choc_JSON.h"

#include <Windows.h>
#include <TlHelp32.h>

#include <atomic>
#include <array>
#include <cmath>
#include <chrono>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_set>
#include <vector>

#include "../support/crt_dialog_suppression.h"

namespace {

// Keep completion budgets above ten times local timings; polling and deliberate
// observation periods do not need to grow with these CI safety margins.
constexpr auto kCompletionTimeout = std::chrono::seconds(60);
constexpr auto kProcessExitTimeout = std::chrono::seconds(120);
constexpr DWORD kCompletionTimeoutMs = static_cast<DWORD>(
    std::chrono::duration_cast<std::chrono::milliseconds>(kCompletionTimeout).count());
constexpr DWORD kProcessExitTimeoutMs = static_cast<DWORD>(
    std::chrono::duration_cast<std::chrono::milliseconds>(kProcessExitTimeout).count());

void pumpMessages() {
  MSG message{};
  while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
}

bool evaluateWebView(effetune::vst::WebViewHost &webView, std::string script,
                     std::string &result, const std::chrono::milliseconds timeout = kCompletionTimeout) {
  struct Evaluation {
    std::atomic_bool complete{false};
    std::string error;
    std::string result;
  };
  // WebView2 can deliver a completion after the test stops waiting for it.
  const auto evaluation = std::make_shared<Evaluation>();
  if (!webView.evaluate(std::move(script), [evaluation](std::string error, std::string value) {
        evaluation->error = std::move(error);
        evaluation->result = std::move(value);
        evaluation->complete.store(true, std::memory_order_release);
      })) {
    return false;
  }
  const auto deadline = std::chrono::steady_clock::now() + timeout;
  while (!evaluation->complete.load(std::memory_order_acquire) &&
         std::chrono::steady_clock::now() < deadline) {
    pumpMessages();
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  if (!evaluation->complete.load(std::memory_order_acquire)) {
    return false;
  }
  result = std::move(evaluation->result);
  return evaluation->error.empty();
}

class ScopedWebViewProfile {
public:
  ScopedWebViewProfile() {
    constexpr wchar_t environmentName[] = L"WEBVIEW2_USER_DATA_FOLDER";
    const auto previousLength =
        GetEnvironmentVariableW(environmentName, nullptr, 0);
    if (previousLength != 0) {
      previousValue_.resize(previousLength);
      const auto copied = GetEnvironmentVariableW(
          environmentName, previousValue_.data(), previousLength);
      if (copied != 0 && copied < previousLength) {
        previousValue_.resize(copied);
        hadPreviousValue_ = true;
      }
    }
    std::error_code error;
    const auto tempRoot = std::filesystem::temp_directory_path(error);
    if (error) {
      return;
    }
    const auto prefix = L"effetune-webview-smoke-" +
                        std::to_wstring(GetCurrentProcessId()) + L"-" +
                        std::to_wstring(GetTickCount64());
    for (std::uint32_t attempt = 0; attempt < 32; ++attempt) {
      auto candidate = tempRoot / (prefix + L"-" + std::to_wstring(attempt));
      error.clear();
      if (std::filesystem::create_directory(candidate, error)) {
        path_ = std::move(candidate);
        break;
      }
      if (error) {
        return;
      }
    }
    if (path_.empty() ||
        SetEnvironmentVariableW(environmentName, path_.c_str()) == FALSE) {
      (void)SetEnvironmentVariableW(
          environmentName, hadPreviousValue_ ? previousValue_.c_str() : nullptr);
      error.clear();
      if (!path_.empty()) {
        std::filesystem::remove(path_, error);
      }
      path_.clear();
      return;
    }
    configured_ = true;
  }

  ~ScopedWebViewProfile() {
    if (!cleanupAttempted_) {
      (void)cleanup();
    }
  }

  ScopedWebViewProfile(const ScopedWebViewProfile &) = delete;
  ScopedWebViewProfile &operator=(const ScopedWebViewProfile &) = delete;

  [[nodiscard]] bool configured() const noexcept { return configured_; }
  [[nodiscard]] const std::filesystem::path &path() const noexcept { return path_; }

  void captureChildProcesses() {
    bool scanSucceeded = false;
    const auto descendants = currentDescendants(scanSucceeded);
    if (!scanSucceeded) {
      processScanFailed_ = true;
      return;
    }
    for (const auto processId : descendants) {
      if (capturedProcessIds_.contains(processId)) {
        continue;
      }
      const auto process = OpenProcess(SYNCHRONIZE, FALSE, processId);
      if (process != nullptr) {
        capturedProcessIds_.insert(processId);
        childProcesses_.push_back(process);
      }
    }
  }

  [[nodiscard]] bool cleanup() {
    cleanupAttempted_ = true;
    restoreEnvironment();
    captureChildProcesses();

    const auto deadline = std::chrono::steady_clock::now() +
                          kProcessExitTimeout;
    bool childrenExited = false;
    while (std::chrono::steady_clock::now() < deadline) {
      captureChildProcesses();
      childrenExited = true;
      for (const auto process : childProcesses_) {
        if (WaitForSingleObject(process, 0) == WAIT_TIMEOUT) {
          childrenExited = false;
          break;
        }
      }
      bool scanSucceeded = false;
      const auto descendants = currentDescendants(scanSucceeded);
      if (childrenExited && scanSucceeded && descendants.empty()) {
        break;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    for (const auto process : childProcesses_) {
      CloseHandle(process);
    }
    childProcesses_.clear();

    bool finalScanSucceeded = false;
    const auto finalDescendants = currentDescendants(finalScanSucceeded);
    if (processScanFailed_ || !childrenExited || !finalScanSucceeded ||
        !finalDescendants.empty()) {
      return false;
    }
    std::error_code error;
    std::filesystem::remove_all(path_, error);
    return !error && !std::filesystem::exists(path_, error);
  }

private:
  [[nodiscard]] static std::unordered_set<DWORD>
  currentDescendants(bool &scanSucceeded) {
    std::unordered_set<DWORD> descendants;
    const auto snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) {
      return descendants;
    }

    struct ProcessEntry {
      DWORD id = 0;
      DWORD parentId = 0;
      std::wstring executable;
    };
    std::vector<ProcessEntry> processes;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snapshot, &entry) == FALSE) {
      CloseHandle(snapshot);
      return descendants;
    }
    do {
      processes.push_back({entry.th32ProcessID, entry.th32ParentProcessID,
                           entry.szExeFile});
    } while (Process32NextW(snapshot, &entry) != FALSE);
    CloseHandle(snapshot);
    scanSucceeded = true;

    std::unordered_set<DWORD> ancestry{GetCurrentProcessId()};
    bool changed = true;
    while (changed) {
      changed = false;
      for (const auto &process : processes) {
        if (ancestry.contains(process.parentId) &&
            ancestry.insert(process.id).second) {
          changed = true;
        }
      }
    }
    for (const auto &process : processes) {
      if (process.id != GetCurrentProcessId() && ancestry.contains(process.id) &&
          _wcsicmp(process.executable.c_str(), L"msedgewebview2.exe") == 0) {
        descendants.insert(process.id);
      }
    }
    return descendants;
  }

  void restoreEnvironment() noexcept {
    if (!configured_) {
      return;
    }
    constexpr wchar_t environmentName[] = L"WEBVIEW2_USER_DATA_FOLDER";
    (void)SetEnvironmentVariableW(
        environmentName, hadPreviousValue_ ? previousValue_.c_str() : nullptr);
    configured_ = false;
  }

  std::filesystem::path path_;
  std::wstring previousValue_;
  std::unordered_set<DWORD> capturedProcessIds_;
  std::vector<HANDLE> childProcesses_;
  bool hadPreviousValue_ = false;
  bool configured_ = false;
  bool cleanupAttempted_ = false;
  bool processScanFailed_ = false;
};

struct ParentWindowContention {
  std::mutex *editorMutex = nullptr;
  std::atomic_bool *childDestroyed = nullptr;
};

constexpr wchar_t kHostSpaceMessagesProperty[] = L"EffeTune.Smoke.HostSpaceMessages";
struct HostSpaceMessages {
  unsigned int downs = 0;
  unsigned int ups = 0;
  bool pressed = false;
  bool playing = false;
  bool valid = true;
};

LRESULT CALLBACK parentWindowProcedure(HWND window, const UINT message,
                                       const WPARAM wParam,
                                       const LPARAM lParam) {
  if ((message == WM_KEYDOWN || message == WM_KEYUP) && wParam == VK_SPACE) {
    auto *space = reinterpret_cast<HostSpaceMessages *>(GetPropW(window, kHostSpaceMessagesProperty));
    if (space != nullptr) {
      const auto down = message == WM_KEYDOWN;
      const auto flags = static_cast<std::uint32_t>(lParam);
      space->valid = space->valid && down != space->pressed &&
          (flags & 0xffffu) == 1u &&
          ((flags >> 16u) & 0xffu) == MapVirtualKeyW(VK_SPACE, MAPVK_VK_TO_VSC) &&
          (flags >> 30u) == (down ? 0u : 3u);
      space->pressed = down;
      if (down) {
        ++space->downs;
        space->playing = !space->playing;
      } else {
        ++space->ups;
      }
      return 0;
    }
  }
  if (message == WM_PARENTNOTIFY && LOWORD(wParam) == WM_DESTROY) {
    auto *contention = reinterpret_cast<ParentWindowContention *>(
        GetWindowLongPtrW(window, GWLP_USERDATA));
    if (contention != nullptr && contention->editorMutex != nullptr &&
        contention->childDestroyed != nullptr) {
      const std::scoped_lock lock(*contention->editorMutex);
      contention->childDestroyed->store(true, std::memory_order_release);
    }
  }
  return DefWindowProcW(window, message, wParam, lParam);
}

[[nodiscard]] std::unordered_set<HWND> messageOnlyStaticWindows() {
  std::unordered_set<HWND> windows;
  auto window = static_cast<HWND>(nullptr);
  while ((window = FindWindowExW(HWND_MESSAGE, window, L"STATIC", nullptr)) !=
         nullptr) {
    windows.insert(window);
  }
  return windows;
}

[[nodiscard]] int runNonPumpingOwnerChild() {
  constexpr wchar_t browserFolderVariable[] =
      L"WEBVIEW2_BROWSER_EXECUTABLE_FOLDER";
  (void)SetEnvironmentVariableW(browserFolderVariable,
                                L"C:\\effetune-nonexistent-webview2-runtime");
  const auto published = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  const auto resumeOwner = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (published == nullptr || resumeOwner == nullptr) {
    if (published != nullptr) CloseHandle(published);
    if (resumeOwner != nullptr) CloseHandle(resumeOwner);
    return 1;
  }
  std::mutex hostMutex;
  std::shared_ptr<effetune::vst::WebViewHost> host;
  std::atomic_bool constructed{false};
  std::thread owner([&] {
    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
      SetEvent(published);
      return;
    }
    auto local = std::make_shared<effetune::vst::WebViewHost>(
        [](const std::string_view) { return R"({"ok":true})"; },
        std::filesystem::path(EFFETUNE_WEBVIEW_ASSET_DIR), true);
    {
      const std::scoped_lock lock(hostMutex);
      host = local;
    }
    constructed.store(true, std::memory_order_release);
    local.reset();
    SetEvent(published);
    (void)WaitForSingleObject(resumeOwner, kCompletionTimeoutMs);
    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::seconds(2);
    while (std::chrono::steady_clock::now() < deadline) {
      MSG message{};
      bool dispatched = false;
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
        dispatched = true;
        TranslateMessage(&message);
        DispatchMessageW(&message);
      }
      if (!dispatched) {
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
      }
    }
    CoUninitialize();
  });
  if (WaitForSingleObject(published, kCompletionTimeoutMs) != WAIT_OBJECT_0) {
    SetEvent(resumeOwner);
    owner.join();
    CloseHandle(resumeOwner);
    CloseHandle(published);
    return 1;
  }
  std::shared_ptr<effetune::vst::WebViewHost> retired;
  {
    const std::scoped_lock lock(hostMutex);
    retired = std::move(host);
  }
  const auto started = std::chrono::steady_clock::now();
  retired.reset();
  const auto elapsed = std::chrono::steady_clock::now() - started;
  SetEvent(resumeOwner);
  owner.join();
  CloseHandle(resumeOwner);
  CloseHandle(published);
  (void)SetEnvironmentVariableW(browserFolderVariable, nullptr);
  return constructed.load(std::memory_order_acquire) &&
                 elapsed < std::chrono::seconds(3)
             ? 0
             : 1;
}

[[nodiscard]] bool runNonPumpingOwnerWatchdog() {
  std::wstring executable(32768, L'\0');
  const auto length = GetModuleFileNameW(
      nullptr, executable.data(), static_cast<DWORD>(executable.size()));
  if (length == 0 || length >= executable.size()) {
    return false;
  }
  executable.resize(length);
  auto commandLine = L"\"" + executable +
                     L"\" --non-pumping-owner-child";
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  if (CreateProcessW(nullptr, commandLine.data(), nullptr, nullptr, FALSE,
                     CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process) ==
      FALSE) {
    return false;
  }
  const auto wait = WaitForSingleObject(process.hProcess, kProcessExitTimeoutMs);
  if (wait != WAIT_OBJECT_0) {
    (void)TerminateProcess(process.hProcess, 1);
    (void)WaitForSingleObject(process.hProcess, kProcessExitTimeoutMs);
  }
  DWORD exitCode = 1;
  const auto exited = wait == WAIT_OBJECT_0 &&
                      GetExitCodeProcess(process.hProcess, &exitCode) != FALSE &&
                      exitCode == 0;
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  return exited;
}

[[nodiscard]] bool writeSfzSmokeSample(const std::filesystem::path &path,
                                     const float gain) {
  constexpr std::uint32_t frames = 256;
  constexpr std::uint32_t sampleRate = 48000;
  std::array<unsigned char, 44 + frames * 2> wav{};
  const auto ascii = [&wav](const std::size_t offset, const std::string_view text) {
    for (std::size_t index = 0; index < text.size(); ++index)
      wav[offset + index] = static_cast<unsigned char>(text[index]);
  };
  const auto littleEndian = [&wav](const std::size_t offset, const std::uint32_t value,
                                  const std::size_t length) {
    for (std::size_t index = 0; index < length; ++index)
      wav[offset + index] = static_cast<unsigned char>(value >> (index * 8));
  };
  ascii(0, "RIFF"); littleEndian(4, static_cast<std::uint32_t>(wav.size() - 8), 4);
  ascii(8, "WAVEfmt "); littleEndian(16, 16, 4); littleEndian(20, 1, 2);
  littleEndian(22, 1, 2); littleEndian(24, sampleRate, 4);
  littleEndian(28, sampleRate * 2, 4); littleEndian(32, 2, 2); littleEndian(34, 16, 2);
  ascii(36, "data"); littleEndian(40, frames * 2, 4);
  for (std::size_t index = 0; index < frames; ++index) {
    const auto value = static_cast<std::int16_t>(std::round(
        std::sin(static_cast<double>(index) * 6.283185307179586 * 440 / sampleRate) *
        32767 * gain));
    littleEndian(44 + index * 2, static_cast<std::uint16_t>(value), 2);
  }
  std::ofstream stream(path, std::ios::binary | std::ios::trunc);
  stream.write(reinterpret_cast<const char *>(wav.data()),
               static_cast<std::streamsize>(wav.size()));
  return stream.good();
}

struct SmokeState {
  std::filesystem::path distortionMeasurement;
  std::filesystem::path sfzFolder;
  std::filesystem::path sfzRegistry;
  std::unique_ptr<effetune::vst::SfzLibrary> sfzLibrary;
  std::atomic_uint32_t hostInfoCalls{0};
  std::atomic_uint32_t telemetryCalls{0};
  std::atomic_uint32_t telemetryDiscardCalls{0};
  std::atomic_uint32_t pipelineRebuildCalls{0};
  std::atomic_uint32_t prematureEmptyRebuildCalls{0};
  std::atomic_uint32_t historyRestoreCalls{0};
  std::atomic_uint32_t masterBypassCalls{0};
  std::atomic_uint32_t externalAppHelpCalls{0};
  std::atomic_uint32_t externalGitHubCalls{0};
  std::atomic_uint32_t externalHelpCalls{0};
  std::atomic_uint32_t remappedExternalHelpCalls{0};
  std::atomic_uint32_t externalAiCalls{0};
  std::atomic_uint32_t invalidExternalDocumentationCalls{0};
  std::atomic_uint64_t contextGeneration{1};
  std::atomic_uint32_t engineSampleRate{48000};
  std::atomic_uint32_t channels{2};
  std::atomic_bool lastMasterBypass{false};
  std::atomic_bool pipelineStateRead{false};
  std::atomic_uint32_t spectrumPluginId{0};
  std::atomic_uint32_t spectrumMode{0};
  std::string irProjectState;
};

[[nodiscard]] std::string responseFor(const std::string_view request, SmokeState &state) {
  if (request.find("test/stageIrProject") != std::string_view::npos) {
    const auto message = choc::json::parse(request);
    state.irProjectState = choc::json::toString(message["payload"]);
    return R"({"ok":true})";
  }
  if (request.find("test/distortionMeasurement") != std::string_view::npos) {
    if (state.distortionMeasurement.empty()) return R"({"ok":true})";
    std::error_code error;
    if (std::filesystem::file_size(state.distortionMeasurement, error) > 128u * 1024u * 1024u || error)
      return R"({"ok":false,"error":"Invalid test measurement file"})";
    std::ifstream file(state.distortionMeasurement, std::ios::binary);
    if (!file) return R"({"ok":false,"error":"Cannot read test measurement file"})";
    const std::string json{std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>()};
    return choc::json::toString(choc::json::create("ok", true, "text", json));
  }
  if (request.find("sfz/") != std::string_view::npos) {
    const auto message = choc::json::parse(request);
    const auto type = message["type"].getWithDefault<std::string>({});
    if (type == "sfz/testReopen") {
      state.sfzLibrary = std::make_unique<effetune::vst::SfzLibrary>(state.sfzRegistry);
      return R"({"ok":true,"data":true})";
    }
    if (type == "sfz/testUpdateSample") {
      return writeSfzSmokeSample(state.sfzFolder / "note.wav", .5f)
          ? R"({"ok":true,"data":true})" : R"({"ok":false,"code":"storage-failed"})";
    }
    if (type == "sfz/testSourceExists") {
      return std::filesystem::is_regular_file(state.sfzFolder / "note.wav") &&
             std::filesystem::is_regular_file(state.sfzFolder / "instrument.sfz")
          ? R"({"ok":true,"data":true})" : R"({"ok":false,"code":"storage-failed"})";
    }
    if (type.starts_with("sfz/") && state.sfzLibrary != nullptr)
      return state.sfzLibrary->request(type.substr(4), choc::json::toString(message["payload"]),
                                      state.sfzFolder);
    return R"({"ok":false,"code":"storage-failed"})";
  }
  if (request.find("spectrum/setTap") != std::string_view::npos) {
    const auto message = choc::json::parse(request);
    const auto payload = message["payload"];
    state.spectrumPluginId.store(static_cast<std::uint32_t>(payload["pluginId"].getWithDefault<std::int64_t>(0)));
    state.spectrumMode.store(payload["enabled"].getWithDefault<bool>(false)
        ? (payload["mode"].getWithDefault<std::string>({}) == "compare" ? 2u : 1u) : 0u);
    return R"({"ok":true})";
  }
  if (request.find("host/getInfo") != std::string_view::npos) {
    state.hostInfoCalls.fetch_add(1, std::memory_order_relaxed);
    return "{\"ok\":true,\"sampleRate\":48000,\"engineSampleRate\":" +
           std::to_string(state.engineSampleRate.load(std::memory_order_relaxed)) +
           ",\"channels\":" + std::to_string(state.channels.load(std::memory_order_relaxed)) +
           ",\"oversamplingFactor\":1,\"latencySamples\":128,"
           "\"processingLatencySamples\":384,\"latencyCompensated\":false,"
           "\"pipelineCpuAverage\":12.5,\"masterBypass\":false,"
           "\"dspReady\":true,"
           "\"executionStates\":[{\"pluginId\":4243,"
           "\"pluginType\":\"AMRadioSimulatorPlugin\",\"state\":\"active\"}],"
           "\"contextGeneration\":" +
           std::to_string(state.contextGeneration.load(std::memory_order_relaxed)) +
           ",\"version\":\"test\"}";
  }
  if (request.find("storage/fileExists") != std::string_view::npos) {
    if (request.find("pipeline-state.json") != std::string_view::npos) {
      return R"({"ok":true,"exists":true})";
    }
    return R"({"ok":true,"exists":false})";
  }
  if (request.find("storage/readFile") != std::string_view::npos) {
    if (request.find("pipeline-state.json") != std::string_view::npos) {
      state.pipelineStateRead.store(true, std::memory_order_release);
      if (!state.irProjectState.empty())
        return choc::json::toString(choc::json::create("ok", true, "success", true, "content", state.irProjectState));
      return R"({"ok":true,"success":true,"content":"{\"pipelineA\":[{\"id\":4243,\"name\":\"AM Radio Simulator\",\"enabled\":true,\"parameters\":{}}],\"pipelineB\":[{\"name\":\"UnavailableFutureEffect\",\"enabled\":true,\"parameters\":{\"future\":1}}],\"currentPipeline\":\"A\"}"})";
    }
    return R"({"ok":true,"success":false,"content":"{}"})";
  }
  if (request.find("config/load") != std::string_view::npos) {
    return R"({"ok":true,"config":{"startupView":"library","columns":2}})";
  }
  if (request.find("telemetry/read") != std::string_view::npos) {
    state.telemetryCalls.fetch_add(1, std::memory_order_relaxed);
    std::string spectra = ",\"spectrumOverlays\":[]";
    const auto mode = state.spectrumMode.load();
    if (mode != 0) {
      const auto encode = [](const float amplitude) {
        std::array<float, 4096> samples{};
        for (std::size_t index = 0; index < samples.size(); ++index)
          samples[index] = amplitude * static_cast<float>(std::sin(6.283185307179586 * 1000.0 * static_cast<double>(index) / 48000.0));
        return choc::base64::encodeToString(samples.data(), sizeof(samples));
      };
      spectra = ",\"spectrumOverlays\":[{\"type\":\"spectrumOverlay\",\"spectrumPluginId\":" +
          std::to_string(state.spectrumPluginId.load()) + ",\"mode\":\"" + (mode == 2 ? "compare" : "after") +
          "\",\"quality\":\"normal\",\"outputBuffer\":\"" + encode(.25f) + "\"," +
          (mode == 2 ? "\"inputBuffer\":\"" + encode(.5f) + "\"," : "") +
          "\"bufferPosition\":0,\"sampleRate\":48000}]";
    }
    return "{\"ok\":true,\"bytes\":16,\"droppedFrames\":0,"
           "\"packet\":\"AQABAJIQAAABAAAAAAAAAA==\",\"masterBypass\":false,"
           "\"contextGeneration\":" +
           std::to_string(state.contextGeneration.load(std::memory_order_relaxed)) +
           ",\"engineSampleRate\":" +
           std::to_string(state.engineSampleRate.load(std::memory_order_relaxed)) +
           ",\"channels\":" + std::to_string(state.channels.load(std::memory_order_relaxed)) +
           ",\"latencySamples\":128,\"processingLatencySamples\":384,"
           "\"latencyCompensated\":false,\"pipelineCpuAverage\":12.5" + spectra + "}";
  }
  if (request.find("telemetry/discard") != std::string_view::npos) {
    state.telemetryDiscardCalls.fetch_add(1, std::memory_order_relaxed);
    return R"({"ok":true})";
  }
  if (request.find("pipeline/assetCommit") != std::string_view::npos) {
    return R"({"ok":true,"state":2})";
  }
  if (request.find("pipeline/assetState") != std::string_view::npos) {
    return R"({"ok":true,"state":3})";
  }
  if (request.find("pipeline/rebuild") != std::string_view::npos) {
    state.pipelineRebuildCalls.fetch_add(1, std::memory_order_relaxed);
    if (!state.pipelineStateRead.load(std::memory_order_acquire) &&
        request.find("\"plugins\":[]") != std::string_view::npos) {
      state.prematureEmptyRebuildCalls.fetch_add(1, std::memory_order_relaxed);
    }
    return R"({"ok":true})";
  }
  if (request.find("pipeline/restoreHistory") != std::string_view::npos) {
    state.historyRestoreCalls.fetch_add(1, std::memory_order_relaxed);
    return R"({"ok":true})";
  }
  if (request.find("pipeline/masterBypass") != std::string_view::npos) {
    state.masterBypassCalls.fetch_add(1, std::memory_order_relaxed);
    state.lastMasterBypass.store(request.find("\"value\":true") != std::string_view::npos,
                                 std::memory_order_relaxed);
    return R"({"ok":true})";
  }
  if (request.find("host/openExternal") != std::string_view::npos) {
    if (request.find("\"url\":\"https://effetune.frieve.com/\"") !=
        std::string_view::npos) {
      state.externalAppHelpCalls.fetch_add(1, std::memory_order_relaxed);
    }
    if (request.find(
            "\"url\":\"https://github.com/Frieve-A/effetune-mixwright\"") !=
        std::string_view::npos) {
      state.externalGitHubCalls.fetch_add(1, std::memory_order_relaxed);
    }
    if (request.find(
            "effetune.frieve.com/docs/i18n/ja/plugins/basics.html#volume") !=
        std::string_view::npos) {
      state.externalHelpCalls.fetch_add(1, std::memory_order_relaxed);
    }
    if (request.find(
            "effetune.frieve.com/docs/i18n/ja/plugins/analyzer.html#level-meter") !=
        std::string_view::npos) {
      state.remappedExternalHelpCalls.fetch_add(1, std::memory_order_relaxed);
    }
    if (request.find("chatgpt.com") != std::string_view::npos) {
      state.externalAiCalls.fetch_add(1, std::memory_order_relaxed);
    }
    if (request.find("choc.localhost") != std::string_view::npos ||
        request.find("effetune-mixwright.localhost") != std::string_view::npos ||
        request.find("effetune-mixwright:") != std::string_view::npos ||
        request.find("analyzer.md") != std::string_view::npos) {
      state.invalidExternalDocumentationCalls.fetch_add(1, std::memory_order_relaxed);
    }
    return R"({"ok":true})";
  }
  return R"({"ok":true,"success":true})";
}

[[nodiscard]] bool runVisualizerStartupProbe(
    HWND parent, const std::filesystem::path &assets,
    const std::filesystem::path &profileRoot) {
  const auto fixture = profileRoot / "visualizer-startup-assets";
  std::error_code error;
  std::filesystem::copy(assets, fixture, std::filesystem::copy_options::recursive, error);
  if (error) {
    std::cerr << "Cannot copy Visualizer startup assets: " << error.message() << '\n';
    return false;
  }
  std::ifstream source(fixture / "effetune.html", std::ios::binary);
  std::string html((std::istreambuf_iterator<char>(source)), {});
  source.close();
  constexpr std::string_view bootstrap = "<script src=\"vst-bootstrap.js\"></script>";
  const auto insertion = html.find(bootstrap);
  if (insertion == std::string::npos) {
    std::cerr << "Visualizer fixture is missing the production bootstrap\n";
    return false;
  }
  // Keep the production document and module startup. Offscreen WebView2 does
  // not deliver RAF reliably, so explicitly pump cancelable callbacks. Hold
  // the existing latency poll until first presentation to expose stale readiness.
  html.insert(insertion + bootstrap.size(), R"HTML(
<script>
(() => {
  Object.defineProperty(document, 'hidden', { get: () => false });
  if (__VST_DISABLE_DSP__) {
    window.electronAPI.loadAudioPreferences = async () => ({ success: true, preferences: { useWasmDsp: false } });
    window.audioPreferences = { useWasmDsp: false };
  }
  const callbacks = new Map(), delayed = new Map();
  let nextFrame = 1, nextDelayed = -1;
  window.requestAnimationFrame = callback => { const id = nextFrame++; callbacks.set(id, callback); return id; };
  window.cancelAnimationFrame = id => callbacks.delete(id);
  const timeout = window.setTimeout, clear = window.clearTimeout;
  window.setTimeout = (callback, delay, ...args) => {
    if (delay !== 250) return timeout(callback, delay, ...args);
    const id = nextDelayed--; delayed.set(id, () => callback(...args)); return id;
  };
  window.clearTimeout = id => delayed.delete(id) || clear(id);
  const probe = window.__visualizerStartupProbe = { frames: 0, draws: 0, history: [], errors: [] };
  window.addEventListener('error', event => probe.errors.push(event.message));
  const drawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function(...args) {
    if (this.canvas.closest('#visualizerView')) probe.draws++;
    return drawImage.apply(this, args);
  };
  const record = () => {
    if (document.documentElement.classList.contains('app-starting')) return;
    const view = window.uiManager?.visualizerView;
    if (!view) return;
    const visualizer = document.body.classList.contains('view-visualizer');
    probe.history.push({ view: visualizer ? 'visualizer' : 'effects',
      state: view.sources.getStatus(), notice: !view.status.hidden ? view.status.textContent : '',
      statusVisible: !view.status.hidden && getComputedStyle(view.status).visibility !== 'hidden' });
  };
  new MutationObserver(record).observe(document, { subtree: true, childList: true,
    characterData: true, attributes: true, attributeFilter: ['class', 'hidden', 'style'] });
  probe.pump = () => {
    const queued = [...callbacks];
    const visualizerFrame = window.uiManager?.visualizerView?.frameRequest;
    for (const [id, callback] of queued) {
      if (!callbacks.delete(id)) continue;
      callback(performance.now());
      if (id === visualizerFrame) probe.frames++;
      record();
    }
  };
  probe.snapshot = () => ({ initialized: window.app?.initialized === true,
    frames: probe.frames, draws: probe.draws, history: probe.history, errors: probe.errors,
    pipeline: window.audioManager?.currentPipeline,
    pipelineA: window.audioManager?.pipelineA?.map(plugin => plugin.id),
    pipelineB: window.audioManager?.pipelineB?.map(plugin => plugin.id),
    generation: window.audioManager?.nativeContextGeneration,
    error: document.getElementById('errorDisplay')?.textContent || '' });
})();
</script>
<script type="module">import './js/visualizer/visualizer-view.js';</script>
)HTML");
  bool allPassed = true;
  for (const std::string_view scenario : {"ready", "new-generation", "unavailable",
                                         "rebuild-failed", "refresh-failed", "disabled"}) {
    auto scenarioHtml = html;
    constexpr std::string_view disabledMarker = "__VST_DISABLE_DSP__";
    scenarioHtml.replace(scenarioHtml.find(disabledMarker), disabledMarker.size(),
                         scenario == "disabled" ? "true" : "false");
    {
      std::ofstream output(fixture / "effetune.html", std::ios::binary | std::ios::trunc);
      output << scenarioHtml;
      if (!output.good()) return false;
    }
    SmokeState state;
    bool initialFalse = false;
    const bool working = scenario == "ready" || scenario == "new-generation";
    int owner = 0;
    effetune::vst::WebViewHost webView(
        [&](const std::string_view request) {
          const auto message = choc::json::parse(request);
          const auto type = message["type"].getWithDefault<std::string>({});
          if (type == "config/load")
            return std::string(R"({"ok":true,"config":{"startupView":"visualizer","columns":2}})");
          if (type == "storage/readFile" && request.find("pipeline-state.json") != std::string_view::npos) {
            state.pipelineStateRead.store(true);
            return std::string(R"({"ok":true,"success":true,"content":"{\"pipelineA\":[{\"id\":17,\"name\":\"DC Offset\",\"enabled\":true,\"parameters\":{\"of\":0}}],\"pipelineB\":[{\"id\":42,\"name\":\"DC Offset\",\"enabled\":true,\"parameters\":{\"of\":0.25}}],\"currentPipeline\":\"B\"}"})");
          }
          if (type == "pipeline/rebuild") {
            if (scenario == "new-generation") state.contextGeneration.store(2);
            const auto response = responseFor(request, state);
            return scenario == "rebuild-failed"
                ? std::string(R"({"ok":false,"error":"Test rebuild rejected"})") : response;
          }
          if (type == "host/getInfo") {
            const bool rebuilt = state.pipelineRebuildCalls.load() > 0;
            if (message["payload"]["startup"].getWithDefault<bool>(false)) initialFalse = !rebuilt;
            if (rebuilt && scenario == "refresh-failed")
              return std::string(R"({"ok":false,"error":"Test readiness snapshot rejected"})");
            auto response = choc::json::parse(responseFor(request, state));
            response.setMember("dspReady", rebuilt && working);
            return choc::json::toString(response);
          }
          // telemetry/read deliberately has the production shape: no readiness.
          return responseFor(request, state);
        }, fixture, false);
    bool attached = webView.attach(&owner, parent,
        effetune::vst::plugin::kDefaultEditorWidth, effetune::vst::plugin::kDefaultEditorHeight);
    ShowWindow(parent, SW_SHOWNOACTIVATE);
    std::string result;
    choc::value::Value snapshot;
    const auto deadline = std::chrono::steady_clock::now() + kCompletionTimeout;
    while (attached && std::chrono::steady_clock::now() < deadline) {
      pumpMessages();
      if (evaluateWebView(webView,
          "(() => { const probe = window.__visualizerStartupProbe; if (!probe) return null; "
          "probe.pump(); return probe.snapshot(); })()", result)) {
        // A ready WebView can still be on the blank document before the probe
        // is installed. Its intentional null result is a bare JSON value.
        snapshot = choc::json::parseValue(result);
        if (snapshot.isObject() && snapshot["initialized"].getWithDefault<bool>(false) &&
            snapshot["frames"].getWithDefault<int>(0) >= 3) break;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    if (!snapshot.isObject()) {
      std::cerr << "Visualizer startup " << scenario << " did not produce a snapshot: " << result << '\n';
      allPassed = false;
      webView.detach(&owner);
      continue;
    }
    const auto history = snapshot["history"];
    bool hasUnavailable = false, hasDisabled = false, effectsPresented = false;
    for (const auto &entry : history) {
      effectsPresented |= entry["view"].getWithDefault<std::string>({}) != "visualizer";
      if (entry["statusVisible"].getWithDefault<bool>(false)) {
        hasUnavailable |= entry["state"].getWithDefault<std::string>({}) == "unavailable";
        hasDisabled |= entry["state"].getWithDefault<std::string>({}) == "disabled";
      }
    }
    const bool statePreserved = snapshot["pipeline"].getWithDefault<std::string>({}) == "B" &&
        snapshot["pipelineA"].size() == 1 && snapshot["pipelineA"][0].getWithDefault<int>(0) == 17 &&
        snapshot["pipelineB"].size() == 1 && snapshot["pipelineB"][0].getWithDefault<int>(0) == 42;
    const bool passed = attached && initialFalse && statePreserved && !effectsPresented &&
        history.size() > 0 && snapshot["frames"].getWithDefault<int>(0) >= 3 &&
        snapshot["errors"].size() == 0 &&
        (working ? !hasUnavailable && !hasDisabled && snapshot["draws"].getWithDefault<int>(0) > 0 &&
                   snapshot["generation"].getWithDefault<int>(0) == (scenario == "new-generation" ? 2 : 1)
                 : scenario == "disabled" ? hasDisabled && !hasUnavailable
                                           : hasUnavailable);
    std::cout << "Visualizer startup " << scenario << ": " << (passed ? "PASS " : "FAIL ")
              << result << std::endl;
    allPassed &= passed;
    webView.detach(&owner);
  }
  return allPassed;
}

} // namespace

int main(const int argc, char **argv) {
  effetune::vst::testing::suppressCrtModalDialogs();
  const auto errorMode = SetErrorMode(0);
  SetErrorMode(errorMode | SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
  if (argc == 2 && std::string_view(argv[1]) ==
                       "--non-pumping-owner-child") {
    return runNonPumpingOwnerChild();
  }
  const bool startupOnly = argc == 4 && std::string_view(argv[1]) == "--visualizer-startup-only" &&
      std::string_view(argv[2]) == "--assets";
  const bool hasMeasurement = argc == 3 && std::string_view(argv[1]) == "--distortion-measurement";
  if (argc != 1 && !startupOnly && !hasMeasurement) {
    std::cerr << "Usage: effetune_webview_smoke [--distortion-measurement <file> | --visualizer-startup-only --assets <directory>]\n";
    return 1;
  }
  if (!startupOnly && !runNonPumpingOwnerWatchdog()) {
    std::cerr << "WebView teardown blocked on a non-pumping owner STA\n";
    return 1;
  }
  ScopedWebViewProfile webViewProfile;
  if (!webViewProfile.configured()) {
    std::cerr << "Unable to create an isolated WebView2 user-data profile\n";
    return 1;
  }
  const auto instance = GetModuleHandleW(nullptr);
  constexpr wchar_t className[] = L"EffeTuneWebViewSmokeParent";
  WNDCLASSW windowClass{};
  windowClass.hInstance = instance;
  windowClass.lpfnWndProc = parentWindowProcedure;
  windowClass.lpszClassName = className;
  if (RegisterClassW(&windowClass) == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
    std::cerr << "Unable to register the WebView smoke parent class\n";
    return 1;
  }
  const auto createParent = [instance, className] {
    return CreateWindowExW(0, className, L"EffeTune WebView Smoke",
                           WS_OVERLAPPEDWINDOW, -30000, -30000, 900, 650,
                           nullptr, nullptr, instance, nullptr);
  };
  const auto startupParent = createParent();
  const bool startupPassed = startupParent != nullptr && runVisualizerStartupProbe(
      startupParent, std::filesystem::absolute(startupOnly ? argv[3] : EFFETUNE_WEBVIEW_ASSET_DIR),
      webViewProfile.path());
  if (startupParent != nullptr) DestroyWindow(startupParent);
  webViewProfile.captureChildProcesses();
  if (startupOnly || !startupPassed) {
    UnregisterClassW(className, instance);
    const bool cleaned = webViewProfile.cleanup();
    if (!cleaned) std::cerr << "Visualizer startup profile cleanup failed\n";
    return startupPassed && cleaned ? 0 : 1;
  }

  // A processor may already have handed an editor a shared lease when
  // terminate retires its owning reference. Explicit shutdown must stop that
  // lease before the processor itself can be destroyed, even when the lease's
  // owner STA is paused and cannot service the release synchronously.
  bool stoppedLeaseRejectedAttach = false;
  {
    const auto leasePublished = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const auto resumeLease = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::mutex leaseMutex;
    std::shared_ptr<effetune::vst::WebViewHost> processorWebView;
    std::atomic_bool attachReturned{true};
    std::atomic_uint32_t bridgeCalls{0};
    std::thread editorLease([&] {
      if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        SetEvent(leasePublished);
        return;
      }
      auto lease = std::make_shared<effetune::vst::WebViewHost>(
          [&bridgeCalls](const std::string_view) {
            bridgeCalls.fetch_add(1, std::memory_order_relaxed);
            return R"({"ok":true})";
          },
          std::filesystem::path(EFFETUNE_WEBVIEW_ASSET_DIR), true);
      {
        const std::scoped_lock lock(leaseMutex);
        processorWebView = lease;
      }
      SetEvent(leasePublished);
      (void)WaitForSingleObject(resumeLease, kCompletionTimeoutMs);
      const auto leaseParent = createParent();
      int leaseOwner = 0;
      attachReturned.store(
          leaseParent != nullptr &&
              lease->attach(&leaseOwner, leaseParent, 240, 160),
          std::memory_order_release);
      lease.reset();
      const auto releaseDeadline =
          std::chrono::steady_clock::now() + std::chrono::seconds(2);
      while (std::chrono::steady_clock::now() < releaseDeadline) {
        MSG message{};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
          TranslateMessage(&message);
          DispatchMessageW(&message);
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
      }
      if (leaseParent != nullptr) {
        DestroyWindow(leaseParent);
      }
      CoUninitialize();
    });
    const auto publishedWait = WaitForSingleObject(leasePublished, kCompletionTimeoutMs);
    std::shared_ptr<effetune::vst::WebViewHost> retiredWebView;
    {
      const std::scoped_lock lock(leaseMutex);
      retiredWebView = std::move(processorWebView);
    }
    const auto shutdownStarted = std::chrono::steady_clock::now();
    if (retiredWebView != nullptr) {
      retiredWebView->shutdown();
    }
    retiredWebView.reset();
    const auto shutdownElapsed =
        std::chrono::steady_clock::now() - shutdownStarted;
    SetEvent(resumeLease);
    editorLease.join();
    stoppedLeaseRejectedAttach =
        publishedWait == WAIT_OBJECT_0 &&
        shutdownElapsed < std::chrono::seconds(3) &&
        !attachReturned.load(std::memory_order_acquire) &&
        bridgeCalls.load(std::memory_order_acquire) == 0;
    CloseHandle(resumeLease);
    CloseHandle(leasePublished);
  }
  if (!stoppedLeaseRejectedAttach) {
    std::cerr << "A stopped WebView lease accepted a late editor attach\n";
    return 1;
  }

  // VST initialize and editor attach are allowed to use different STAs. A
  // pending generation from initialize must be retired without touching it on
  // the editor STA; every later operation must run on the editor's pumping STA.
  bool splitStaOperationsMarshalled = false;
  {
    const auto created = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const auto releaseCreator = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const auto attached = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const auto resized = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const auto stopEditor = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::mutex splitMutex;
    std::shared_ptr<effetune::vst::WebViewHost> splitHost;
    int splitOwner = 0;
    std::atomic_bool splitAttached{false};
    std::thread creator([&] {
      if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        SetEvent(created);
        return;
      }
      auto local = std::make_shared<effetune::vst::WebViewHost>(
          [](const std::string_view) { return R"({"ok":true})"; },
          std::filesystem::path(EFFETUNE_WEBVIEW_ASSET_DIR), true);
      {
        const std::scoped_lock lock(splitMutex);
        splitHost = local;
      }
      local.reset();
      SetEvent(created);
      (void)WaitForSingleObject(releaseCreator, kCompletionTimeoutMs);
      MSG message{};
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
      }
      CoUninitialize();
    });
    (void)WaitForSingleObject(created, kCompletionTimeoutMs);
    std::shared_ptr<effetune::vst::WebViewHost> mainSplitHost;
    {
      const std::scoped_lock lock(splitMutex);
      mainSplitHost = splitHost;
      splitHost.reset();
    }
    std::thread editor([&] {
      if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        SetEvent(attached);
        return;
      }
      const auto splitParent = createParent();
      std::shared_ptr<effetune::vst::WebViewHost> local;
      {
        const std::scoped_lock lock(splitMutex);
        local = mainSplitHost;
      }
      splitAttached.store(
          local != nullptr && splitParent != nullptr &&
              local->attach(&splitOwner, splitParent, 240, 160),
          std::memory_order_release);
      local.reset();
      SetEvent(attached);
      while (WaitForSingleObject(stopEditor, 0) == WAIT_TIMEOUT) {
        MSG message{};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
          TranslateMessage(&message);
          DispatchMessageW(&message);
        }
        if (splitParent != nullptr) {
          for (auto child = GetWindow(splitParent, GW_CHILD); child != nullptr;
               child = GetWindow(child, GW_HWNDNEXT)) {
            RECT bounds{};
            if (GetWindowRect(child, &bounds) != FALSE &&
                bounds.right - bounds.left == 321 &&
                bounds.bottom - bounds.top == 213) {
              SetEvent(resized);
              break;
            }
          }
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
      }
      if (splitParent != nullptr) {
        DestroyWindow(splitParent);
      }
      CoUninitialize();
    });
    const auto attachedWait = WaitForSingleObject(attached, kCompletionTimeoutMs);
    bool evaluateReturnedBoundedly = false;
    if (attachedWait == WAIT_OBJECT_0 && mainSplitHost != nullptr &&
        splitAttached.load(std::memory_order_acquire)) {
      mainSplitHost->resize(&splitOwner, 321, 213);
      const auto evaluateStarted = std::chrono::steady_clock::now();
      (void)mainSplitHost->evaluate("true", {});
      evaluateReturnedBoundedly =
          std::chrono::steady_clock::now() - evaluateStarted <
          std::chrono::seconds(2);
    }
    const auto resizeWait = WaitForSingleObject(resized, kCompletionTimeoutMs);
    SetEvent(releaseCreator);
    creator.join();
    mainSplitHost.reset();
    SetEvent(stopEditor);
    editor.join();
    splitStaOperationsMarshalled =
        attachedWait == WAIT_OBJECT_0 &&
        splitAttached.load(std::memory_order_acquire) &&
        resizeWait == WAIT_OBJECT_0 && evaluateReturnedBoundedly;
    CloseHandle(stopEditor);
    CloseHandle(resized);
    CloseHandle(attached);
    CloseHandle(releaseCreator);
    CloseHandle(created);
  }
  if (!splitStaOperationsMarshalled) {
    std::cerr << "Split-STA WebView operations did not marshal to the editor owner\n";
    return 1;
  }
  auto parent = createParent();
  if (parent == nullptr) {
    std::cerr << "Unable to create the WebView smoke parent window\n";
    return 1;
  }

  SmokeState smokeState;
  if (hasMeasurement) smokeState.distortionMeasurement = argv[2];
  smokeState.sfzFolder = webViewProfile.path() / "sfz-source";
  smokeState.sfzRegistry = webViewProfile.path() / "sfz-registry.json";
  std::error_code sfzError;
  std::filesystem::create_directory(smokeState.sfzFolder, sfzError);
  {
    std::ofstream first(smokeState.sfzFolder / "instrument.sfz");
    std::ofstream second(smokeState.sfzFolder / "second.sfz");
    first << "<region> sample=note.wav key=60";
    second << "<region> sample=note.wav key=61";
    if (sfzError || !first.good() || !second.good() ||
        !writeSfzSmokeSample(smokeState.sfzFolder / "note.wav", .25f)) {
      DestroyWindow(parent);
      std::cerr << "Unable to create the native SFZ source fixture\n";
      return 1;
    }
  }
  smokeState.sfzLibrary = std::make_unique<effetune::vst::SfzLibrary>(smokeState.sfzRegistry);
  std::atomic_bool evaluationComplete{false};
  std::atomic_bool evaluationPending{false};
  std::atomic_bool uiReady{false};
  std::string evaluationError;
  std::string evaluationResult;
  std::string readinessDiagnostics;
  bool telemetryDelivered = false;
  bool spectrumOverlayRendered = false;
  std::string spectrumOverlayDiagnostics;
  bool amRadioHudDisplayed = false;
  std::string amRadioHudDiagnostics;
  bool dynamicLatencyServiced = false;
  bool nativePerformanceStatusVisible = false;
  bool historyUsedSingleNativeRestore = false;
  bool updatePluginRoutedByOwnership = false;
  bool unsupportedStateWarningShown = false;
  bool hiddenContextSynchronized = false;
  bool hiddenTelemetryDiscarded = false;
  bool contextMenuDisabled = false;
  bool homeKeyReservedForHost = false;
  bool spaceKeyRoutingValid = false;
  bool clipboardReachable = false;
  bool libraryEntriesDisabled = false;
  bool headerControlsAreVstSpecific = false;
  bool visualizerNavigationWorks = false;
  std::string visualizerNavigationDiagnostics;
  bool configDialogCategoriesValid = false;
  std::string configDialogDiagnostics;
  bool languageChangedImmediately = false;
  bool measurementImportAvailable = false;
  std::string measurementImportDiagnostics;
  bool lateEvaluationIsolated = false;
  bool upstream213IntegrationValid = false;
  bool irReverbReady = false;
  bool reopenedIrReverbReady = false;
  std::string irReverbDiagnostics;
  std::string upstream213IntegrationDiagnostics;
  bool aboutNoticesReachable = false;
  bool externalLinksRouted = false;
  bool isolatedWebOrigin = false;
  bool offThreadUiTeardownCompleted = false;
  bool dispatcherIdentityProtected = false;
  bool masterToggleReachedNative = false;
  bool defaultViewportFits = false;
  bool reattachedWithFreshWebView = false;
  bool editorOwnershipRespected = true;
  bool recoveredAfterParentDestruction = false;
  bool reopenedReadyEditorWasRebuilt = false;
  bool missingResourceGuidanceShown = false;
  bool missingResourceFixtureReady = false;
  bool missingResourceFixtureCleanupSucceeded = true;
  bool multiThreadedApartmentDiagnosed = false;
  bool editorReportedReady = false;
  bool attached = false;
  {
    int firstEditorOwner = 0;
    int secondEditorOwner = 0;
    int thirdEditorOwner = 0;
    int fourthEditorOwner = 0;
    void *activeEditorOwner = &firstEditorOwner;
    const auto nativeAssetRoot =
        std::filesystem::absolute(EFFETUNE_WEBVIEW_ASSET_DIR).make_preferred();
    const std::filesystem::path extendedAssetRoot(L"\\\\?\\" + nativeAssetRoot.native());
    effetune::vst::WebViewHost webView(
        [&smokeState](const std::string_view request) {
          return responseFor(request, smokeState);
        },
        extendedAssetRoot, false);
    editorOwnershipRespected = !webView.isAttachedTo(activeEditorOwner) &&
        !webView.isAttachedTo(nullptr) &&
        !webView.attach(&secondEditorOwner, nullptr, 900, 650) &&
        !webView.isAttachedTo(&secondEditorOwner);
    attached = webView.attach(activeEditorOwner, parent,
                              effetune::vst::plugin::kDefaultEditorWidth,
                              effetune::vst::plugin::kDefaultEditorHeight);
    if (attached) {
      editorOwnershipRespected = webView.isAttachedTo(activeEditorOwner) &&
          !webView.attach(&secondEditorOwner, nullptr, 900, 650) &&
          webView.isAttachedTo(activeEditorOwner) &&
          !webView.isAttachedTo(&secondEditorOwner) && editorOwnershipRespected;
      ShowWindow(parent, SW_SHOWNOACTIVATE);
      const auto deadline = std::chrono::steady_clock::now() + kCompletionTimeout;
      auto nextEvaluation = std::chrono::steady_clock::now() + std::chrono::seconds(1);
      while ((!uiReady.load(std::memory_order_acquire) ||
              smokeState.hostInfoCalls.load(std::memory_order_relaxed) == 0) &&
             std::chrono::steady_clock::now() < deadline) {
        MSG message{};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
          TranslateMessage(&message);
          DispatchMessageW(&message);
        }
        if (!evaluationPending.load(std::memory_order_acquire) &&
            std::chrono::steady_clock::now() >= nextEvaluation) {
          evaluationPending.store(true, std::memory_order_release);
          const auto requested = webView.evaluate(
              "Object.keys(window.pluginManager?.pluginClasses || {}).length",
              [&](std::string error, std::string result) {
                evaluationError = std::move(error);
                evaluationResult = std::move(result);
                try {
                  uiReady.store(std::stoul(evaluationResult) >= 60u,
                                std::memory_order_release);
                } catch (const std::exception &) {
                  uiReady.store(false, std::memory_order_release);
                }
                evaluationComplete.store(true, std::memory_order_release);
                evaluationPending.store(false, std::memory_order_release);
              });
          if (!requested) {
            evaluationPending.store(false, std::memory_order_release);
          }
          nextEvaluation = std::chrono::steady_clock::now() + std::chrono::milliseconds(250);
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
      }

      auto evaluate = [&](std::string script, std::string &result) {
        return evaluateWebView(webView, std::move(script), result);
      };
      auto waitForJavascript = [&](const std::string &expression,
                                   const std::chrono::seconds timeout) {
        const auto conditionDeadline = std::chrono::steady_clock::now() + timeout;
        while (std::chrono::steady_clock::now() < conditionDeadline) {
          std::string result;
          if (evaluate(expression, result) && result == "true") {
            return true;
          }
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }
        return false;
      };

      if (!uiReady.load(std::memory_order_acquire)) {
        (void)evaluate(
            "JSON.stringify({href:window.location.href,readyState:document.readyState,"
            "title:document.title,loadError:document.documentElement.dataset.effetuneLoadError||'',"
            "body:(document.body?.innerText||'').slice(0,240)})",
            readinessDiagnostics);
        if (readinessDiagnostics.empty()) {
          readinessDiagnostics =
              effetune::vst::WebViewHost::diagnosticText(webView.status());
        }
      }

      if (uiReady.load(std::memory_order_acquire)) {
        std::string ignored;
        isolatedWebOrigin = evaluate(
            "window.location.origin === 'https://effetune-mixwright.localhost'",
            ignored) && ignored == "true";
        std::string timedOutResult = "unchanged";
        lateEvaluationIsolated = !evaluateWebView(
            webView, "window.__vstLateEvaluation = true", timedOutResult,
            std::chrono::milliseconds::zero()) &&
            waitForJavascript("window.__vstLateEvaluation === true", kCompletionTimeout) &&
            timedOutResult == "unchanged";
        webView.serviceInitialisation();
        editorReportedReady =
            webView.status() == effetune::vst::WebViewStatus::ready;
        unsupportedStateWarningShown = waitForJavascript(
            "window.app?.initialized === true && "
            "window.audioManager?.unsupportedWarningShown === true && "
            "document.getElementById('errorDisplay')?.textContent === "
            "'Some effects are unavailable and were bypassed.'",
            kCompletionTimeout);
        nativePerformanceStatusVisible = waitForJavascript(
            "window.audioManager?.dspPipelineLatencySamples === 384 && "
            "window.audioManager?.pipelineCpuAveragePercent === 12.5 && "
            "document.getElementById('pipelineLatency')?.textContent.includes('384') && "
            "document.getElementById('pipelineCpuValue')?.textContent.includes('12.5') && "
            "document.getElementById('pipelineCpuMeterFill')?.style.width === '12.5%'",
            kCompletionTimeout);
        amRadioHudDisplayed = waitForJavascript(
            "(() => { const am = window.audioManager?.pipelineA?.find(plugin => "
            "plugin?.constructor?.name === 'AMRadioSimulatorPlugin'); "
            "const canvas = am?.hudCanvas; if (!canvas || canvas.width < 1 || "
            "canvas.height < 1 || am.executionState?.state !== 'active') return false; "
            "const labels = []; const prototype = CanvasRenderingContext2D.prototype; "
            "const fillText = prototype.fillText; const canRunAnimation = am.canRunAnimation; "
            "try { prototype.fillText = function(text, ...args) { labels.push(String(text)); "
            "return fillText.call(this, text, ...args); }; am.canRunAnimation = () => true; "
            "am.drawHud(); } finally { prototype.fillText = fillText; "
            "am.canRunAnimation = canRunAnimation; } "
            "return labels.includes('S METER') && labels.includes('AGC GAIN'); })()",
            kCompletionTimeout);
        if (!amRadioHudDisplayed) {
          (void)evaluate(
              "(() => { const audio = window.audioManager; const am = "
              "audio?.pipelineA?.find(plugin => plugin?.constructor?.name === "
              "'AMRadioSimulatorPlugin'); return JSON.stringify({ initialized: "
              "window.app?.initialized, pipelineA: audio?.pipelineA?.map(plugin => ({ id: "
              "plugin.id, type: plugin?.constructor?.name })), pending: "
              "audio?.pendingNativeExecutionStates, snapshot: "
              "audio?.getDspExecutionStateSnapshot?.(), amState: am?.executionState, "
              "hasCanvas: !!am?.hudCanvas, canvasWidth: am?.hudCanvas?.width, "
              "canvasHeight: am?.hudCanvas?.height }); })()",
              amRadioHudDiagnostics);
        }
        const auto latencyServiceStarted = std::chrono::steady_clock::now();
        const auto latencyServiceScheduled = evaluate(
            "(() => { const hostCall = window.__effetuneHostCall; "
            "window.__vstLatencyHostInfoCalls = 0; "
            "window.__effetuneHostCall = (type, payload) => { "
            "if (type === 'host/getInfo') window.__vstLatencyHostInfoCalls += 1; "
            "return hostCall(type, payload); }; "
            "window.audioManager.scheduleLatencyService(); "
            "window.audioManager.scheduleLatencyService(); return true; })()",
            ignored);
        dynamicLatencyServiced = latencyServiceScheduled && waitForJavascript(
            "window.__vstLatencyHostInfoCalls === 1", kCompletionTimeout) &&
            std::chrono::steady_clock::now() - latencyServiceStarted >=
                std::chrono::milliseconds(200);

        const auto historyReady = waitForJavascript(
            "window.app?.initialized === true && !!window.audioManager?.workletNode",
            kCompletionTimeout);
        const auto historyRestoreStarted = historyReady && evaluate(
            "(() => { const history = window.pipelineManager?.historyManager; "
            "if (!history) return false; "
            "window.__vstHistoryOriginalHostCall = window.__effetuneHostCall; "
            "window.__vstHistoryCalls = []; "
            "window.__effetuneHostCall = (type, payload) => { "
            "if (typeof type === 'string' && type.startsWith('pipeline/')) "
            "window.__vstHistoryCalls.push(type); "
            "return window.__vstHistoryOriginalHostCall(type, payload); }; "
            "history.history = [{ pipelineA: [], pipelineB: null, currentPipeline: 'A' }]; "
            "history.historyIndex = 0; history.loadStateFromHistory(); return true; })()",
            ignored) && ignored == "true";
        const auto historyRequestObserved = historyRestoreStarted && waitForJavascript(
            "window.__vstHistoryCalls?.filter(type => type === 'pipeline/restoreHistory').length "
            "=== 1 && window.__vstHistoryCalls?.filter(type => type === "
            "'pipeline/rebuild').length === 0",
            kCompletionTimeout);
        const auto historyDrainDeadline =
            std::chrono::steady_clock::now() + std::chrono::milliseconds(100);
        while (std::chrono::steady_clock::now() < historyDrainDeadline) {
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }
        std::string historyResult;
        const auto historyRequestVerified = historyRequestObserved && evaluate(
            "window.__vstHistoryCalls?.filter(type => type === 'pipeline/restoreHistory').length "
            "=== 1 && window.__vstHistoryCalls?.filter(type => type === "
            "'pipeline/rebuild').length === 0",
            historyResult) && historyResult == "true";
        std::string historyCleanupResult;
        const auto historyWrapperRestored = evaluate(
            "(() => { const original = window.__vstHistoryOriginalHostCall; "
            "if (typeof original === 'function') window.__effetuneHostCall = original; "
            "delete window.__vstHistoryOriginalHostCall; delete window.__vstHistoryCalls; "
            "return true; })()",
            historyCleanupResult) && historyCleanupResult == "true";
        historyUsedSingleNativeRestore =
            historyReady && historyRestoreStarted && historyRequestVerified && historyWrapperRestored;

        // What is under test here is which pipeline an individual update is
        // routed to, not when the coalesced image leaves. This WebView is parented
        // offscreen and never composited, so it may receive no animation frames at
        // all while document.hidden stays false; publishing the queue explicitly
        // keeps the verdict independent of that. The per-frame coalescing itself is
        // verified deterministically in tests/esm/vst-audio-manager.test.mjs.
        // Staying synchronous also confines the window in which the real pipelines
        // and the real bridge are replaced by stubs to this single evaluation, so a
        // concurrent update from the live UI cannot be silently dropped.
        std::string updateRouteResult;
        updatePluginRoutedByOwnership = evaluate(
            R"JS((() => {
              const audio = window.audioManager;
              if (!audio?.nativePort) return false;
              // Anything the running UI already queued belongs to the real bridge,
              // so it leaves before the stub is installed.
              audio.nativePort.flushPluginUpdates();
              const originalHostCall = window.__effetuneHostCall;
              const restored = {
                pipelineA: audio.pipelineA,
                pipelineB: audio.pipelineB,
                pipeline: audio.pipeline,
                currentPipeline: audio.currentPipeline
              };
              const calls = [];
              try {
                window.__effetuneHostCall = (type, payload) => {
                  if (type !== 'pipeline/updatePlugin') return originalHostCall(type, payload);
                  calls.push(payload);
                  return Promise.resolve({ ok: true });
                };
                audio.pipelineA = [{ id: 6101, name: 'Active A' }];
                audio.pipelineB = [{ id: 6102, name: 'Inactive B' }];
                audio.currentPipeline = 'A';
                audio.pipeline = audio.pipelineA;
                audio.nativePort.postMessage({ type: 'updatePlugin',
                  plugin: { id: 6102, type: 'Gain', enabled: true, parameters: {} } });
                audio.nativePort.postMessage({ type: 'updatePlugin',
                  plugin: { id: 6103, type: 'Gain', enabled: true, parameters: {} } });
                audio.nativePort.flushPluginUpdates();
              } finally {
                audio.pipelineA = restored.pipelineA;
                audio.pipelineB = restored.pipelineB;
                audio.pipeline = restored.pipeline;
                audio.currentPipeline = restored.currentPipeline;
                window.__effetuneHostCall = originalHostCall;
              }
              // The update owned by the inactive pipeline is routed to B, and the
              // one owned by neither is dropped rather than routed anywhere.
              return calls.length === 1 && calls[0].pipeline === 'B' &&
                calls[0].plugin.name === 'Inactive B';
            })())JS",
            updateRouteResult) && updateRouteResult == "true";

        const auto installedTelemetrySubscriber = evaluate(
            "(() => { window.__vstSmokeTelemetryFrames = 0; "
            "window.dspTelemetryHub?.subscribe(4242, 1, () => "
            "{ window.__vstSmokeTelemetryFrames += 1; }); "
            "void window.audioManager?.pollNativeTelemetry(); return true; })()",
            ignored);
        telemetryDelivered = installedTelemetrySubscriber && waitForJavascript(
            "window.__vstSmokeTelemetryFrames > 0", kCompletionTimeout);

        const auto hiddenInstalled = evaluate(
            "(() => { Object.defineProperty(document, 'hidden', "
            "{ configurable: true, value: true }); return document.hidden === true; })()",
            ignored);
        const auto rebuildCallsBefore =
            smokeState.pipelineRebuildCalls.load(std::memory_order_relaxed);
        smokeState.engineSampleRate.store(96000, std::memory_order_relaxed);
        smokeState.channels.store(4, std::memory_order_relaxed);
        smokeState.contextGeneration.store(2, std::memory_order_relaxed);
        const auto hiddenPollStarted = evaluate(
            "(() => { void window.audioManager?.pollNativeTelemetry(); return document.hidden; })()",
            ignored);
        hiddenContextSynchronized = hiddenInstalled && hiddenPollStarted && waitForJavascript(
            "window.audioManager?.nativeContextGeneration === 2 && "
            "window.audioManager?.audioContext?.sampleRate === 96000 && "
            "window.audioManager?.audioContext?.destination?.channelCount === 4 && "
            "window.audioManager?.outputChannelCount === 4 && "
            "window.workletNode?.channelCount === 4",
            kCompletionTimeout) &&
            smokeState.pipelineRebuildCalls.load(std::memory_order_relaxed) > rebuildCallsBefore;

        const auto discardCallsBefore =
            smokeState.telemetryDiscardCalls.load(std::memory_order_relaxed);
        const auto resumedTelemetry = evaluate(
            "(() => { window.__vstResumeTelemetryChecked = false; "
            "void (async () => { Object.defineProperty(document, 'hidden', "
            "{ configurable: true, value: false }); "
            "const before = window.__vstSmokeTelemetryFrames; "
            "await window.audioManager.pollNativeTelemetry(); "
            "const afterDiscard = window.__vstSmokeTelemetryFrames; "
            "await window.audioManager.pollNativeTelemetry(); "
            "window.__vstResumeTelemetryChecked = before === afterDiscard && "
            "window.__vstSmokeTelemetryFrames > afterDiscard; })(); return true; })()",
            ignored);
        hiddenTelemetryDiscarded = resumedTelemetry && waitForJavascript(
            "window.__vstResumeTelemetryChecked === true", kCompletionTimeout) &&
            smokeState.telemetryDiscardCalls.load(std::memory_order_relaxed) > discardCallsBefore;

        contextMenuDisabled = evaluate(
            "(() => { const event = new MouseEvent('contextmenu', "
            "{ bubbles: true, cancelable: true }); document.body.dispatchEvent(event); "
            "return event.defaultPrevented; })()",
            ignored) && ignored == "true";

        homeKeyReservedForHost = evaluate(
            R"JS((() => {
              let downstreamCalls = 0;
              const downstream = () => { downstreamCalls += 1; };
              window.addEventListener('keydown', downstream, true);
              const input = document.createElement('input');
              document.body.appendChild(input);
              let correct = true;
              for (let modifiers = 0; modifiers < 16; ++modifiers) {
                const options = { key: 'Home', bubbles: true, cancelable: true,
                  ctrlKey: !!(modifiers & 1), shiftKey: !!(modifiers & 2),
                  altKey: !!(modifiers & 4), metaKey: !!(modifiers & 8) };
                input.blur();
                const outside = new KeyboardEvent('keydown', options);
                document.body.dispatchEvent(outside);
                input.focus();
                const editing = new KeyboardEvent('keydown', options);
                input.dispatchEvent(editing);
                correct &&= outside.defaultPrevented && !editing.defaultPrevented;
              }
              input.remove();
              window.removeEventListener('keydown', downstream, true);
              return correct && downstreamCalls === 16;
            })())JS",
            ignored) && ignored == "true";

        HostSpaceMessages hostSpace;
        const auto observingHostSpace = SetPropW(parent, kHostSpaceMessagesProperty, &hostSpace) != FALSE;
        const auto spaceBridgeStarted = observingHostSpace && evaluate(
            R"JS((() => {
              window.__vstSmokeSpaceBridge = { done: false, responses: [], error: '' };
              void (async () => {
                const result = window.__vstSmokeSpaceBridge;
                try {
                  result.responses.push(await window.vst_forwardHostSpace('down', false));
                  result.responses.push(await window.vst_forwardHostSpace(true));
                  for (let press = 0; press < 2; ++press) {
                    result.responses.push(await window.vst_forwardHostSpace(true, false));
                    result.responses.push(await window.vst_forwardHostSpace(false, false));
                  }
                } catch (error) {
                  result.error = String(error);
                } finally {
                  result.done = true;
                }
              })();
              return true;
            })())JS", ignored) && ignored == "true";
        const auto spaceBridgeCompleted = spaceBridgeStarted && waitForJavascript(
            "(window.__vstSmokeSpaceBridge?.done === true)", kCompletionTimeout);
        const auto spaceBridgeAccepted = evaluate(
            "JSON.stringify(window.__vstSmokeSpaceBridge?.responses) === "
            "'[false,false,true,true,true,true]'", ignored) && ignored == "true";
        const auto spaceDefaultsValid = evaluate(
            R"JS((() => {
              let correct = true;
              window.__vstSmokeSpaceDefaults = [];
              for (const [tag, type, needsSpace] of [
                ['div', '', false], ['input', 'range', false], ['input', 'text', true],
                ['input', 'checkbox', true], ['button', '', true], ['textarea', '', true],
                ['select', '', true], ['summary', '', true]
              ]) {
                const target = document.createElement(tag);
                if (type) target.type = type;
                if (tag === 'select') target.appendChild(new Option('Space key fixture', 'test'));
                document.body.appendChild(target);
                const event = new KeyboardEvent('keydown', {
                  key: ' ', code: 'Space', bubbles: true, cancelable: true
                });
                target.dispatchEvent(event);
                window.__vstSmokeSpaceDefaults.push({ tag, type, needsSpace, prevented: event.defaultPrevented });
                // The shared select adapter consumes Space to open its list.
                correct &&= tag === 'select'
                  ? event.defaultPrevented && target.getAttribute('aria-expanded') === 'true'
                  : event.defaultPrevented === !needsSpace;
                if (tag === 'select') {
                  target.dispatchEvent(new KeyboardEvent('keydown', {
                    key: 'Escape', bubbles: true, cancelable: true
                  }));
                }
                target.remove();
              }
              return correct;
            })())JS", ignored) && ignored == "true";
        pumpMessages();
        spaceKeyRoutingValid = spaceBridgeCompleted && spaceBridgeAccepted && spaceDefaultsValid && hostSpace.valid &&
            hostSpace.downs == 2 && hostSpace.ups == 2 && !hostSpace.pressed && !hostSpace.playing;
        if (!spaceKeyRoutingValid) {
          (void)evaluate("JSON.stringify(window.__vstSmokeSpaceBridge)", ignored);
          std::cerr << "Host Space diagnostics: observing=" << observingHostSpace
                    << ", started=" << spaceBridgeStarted << ", completed=" << spaceBridgeCompleted
                    << ", accepted=" << spaceBridgeAccepted
                    << ", defaults=" << spaceDefaultsValid << ", downs=" << hostSpace.downs
                    << ", ups=" << hostSpace.ups << ", flags=" << hostSpace.valid
                    << ", bridge=" << ignored << '\n';
          (void)evaluate("JSON.stringify(window.__vstSmokeSpaceDefaults)", ignored);
          std::cerr << "Host Space defaults: " << ignored << '\n';
        }
        (void)RemovePropW(parent, kHostSpaceMessagesProperty);

        clipboardReachable = evaluate(
            "(() => !!document.getElementById('pasteButton') && "
            "typeof window.pipelineManager?.clipboardManager?.handlePaste === 'function' && "
            "!String(window.pipelineManager.clipboardManager.handlePaste).includes(\"searchParams.get('dbt')\"))()",
            ignored) && ignored == "true";

        libraryEntriesDisabled = evaluate(
            "(() => { const before = !document.body.classList.contains('view-library'); "
            "const event = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, "
            "bubbles: true, cancelable: true }); document.dispatchEvent(event); "
            "return before && !event.defaultPrevented && "
            "!document.body.classList.contains('view-library') && "
            "window.appConfig?.startupView === 'effects'; })()",
            ignored) && ignored == "true";

        headerControlsAreVstSpecific = evaluate(
            "(() => { const controls = document.querySelector('.header-buttons > "
            ".vst-os-controls'); const labels = [...(controls?.querySelectorAll("
            "'.vst-os-control > span') || [])].map(label => label.textContent.trim()); "
            "const firstLabelStyle = getComputedStyle(controls?.querySelector("
            "'.vst-os-control > span')); const firstSelectStyle = getComputedStyle("
            "controls?.querySelector('.vst-os-control > select')); "
            "const settings = document.querySelector('.settings-menu-container'); "
            "const themeColorProbe = document.createElement('span'); "
            "themeColorProbe.style.color = 'var(--et-text-secondary)'; "
            "themeColorProbe.style.borderTopColor = 'var(--et-border-strong)'; "
            "document.body.appendChild(themeColorProbe); "
            "const themeColor = getComputedStyle(themeColorProbe).color; "
            "const themeBorderColor = getComputedStyle(themeColorProbe).borderTopColor; "
            "themeColorProbe.remove(); "
            "return !!controls && controls.nextElementSibling === settings && "
            "labels.join('|') === 'Upsampling Factor:|Phase:|Quality:' && "
            "firstLabelStyle.fontSize === '14px' && "
            "getComputedStyle(document.documentElement).getPropertyValue("
            "'--et-text-secondary').trim() !== '' && "
            "firstLabelStyle.color === themeColor && "
            "firstSelectStyle.fontSize === '14px' && "
            "firstSelectStyle.backgroundImage !== 'none' && "
            "firstSelectStyle.borderTopColor === themeBorderColor && "
            "getComputedStyle(controls.querySelector('.vst-os-control')).flexDirection === "
            "'row' && "
            "getComputedStyle(document.querySelector('.subtitle-container')).display === "
            "'none' && "
            "['effectPipelineButton', 'visualizerButton'].every(id => { "
            "const button = document.getElementById(id); return !!button && !button.disabled && "
            "getComputedStyle(button).display !== 'none' && "
            "getComputedStyle(button).visibility === 'visible'; }) && "
            "['openMusicButton', 'openLibraryButton'].every(id => "
            "getComputedStyle(document.getElementById(id)).display === 'none') && "
            "getComputedStyle(document.getElementById('whatsThisLink')).display === "
            "'none'; })()",
            ignored) && ignored == "true";

        const auto visualizerClicked = evaluate(
            "(() => { document.getElementById('visualizerButton')?.click(); return true; })()",
            ignored) && ignored == "true";
        const auto visualizerOpened = visualizerClicked && waitForJavascript(
            "(() => { const view = document.getElementById('visualizerView'); "
            "const visualizer = window.uiManager?.visualizerView; "
            "return !!view?.isConnected && getComputedStyle(view).display !== 'none' && "
            "document.body.classList.contains('view-visualizer') && "
            "visualizer?.visible === true && visualizer.sources?.active === true && "
            "document.getElementById('visualizerButton')?.getAttribute('aria-pressed') === 'true' && "
            "document.getElementById('effectPipelineButton')?.getAttribute('aria-pressed') === 'false'; })()",
            kCompletionTimeout);
        const auto effectsClicked = evaluate(
            "(() => { document.getElementById('effectPipelineButton')?.click(); return true; })()",
            ignored) && ignored == "true";
        const auto effectsRestored = effectsClicked && waitForJavascript(
            "(() => { const view = document.getElementById('visualizerView'); "
            "const visualizer = window.uiManager?.visualizerView; "
            "return !!view?.isConnected && getComputedStyle(view).display === 'none' && "
            "!document.body.classList.contains('view-visualizer') && "
            "visualizer?.visible === false && visualizer.sources?.active === false && "
            "visualizer.frameRequest === null && window.audioManager?.visualizerSources?.length === 0 && "
            "document.getElementById('visualizerButton')?.getAttribute('aria-pressed') === 'false' && "
            "document.getElementById('effectPipelineButton')?.getAttribute('aria-pressed') === 'true'; })()",
            kCompletionTimeout);
        visualizerNavigationWorks = visualizerOpened && effectsRestored;
        if (!visualizerNavigationWorks) {
          (void)evaluate(
              "JSON.stringify({bodyClasses:document.body.className,"
              "mounted:!!document.getElementById('visualizerView')?.isConnected,"
              "visible:window.uiManager?.visualizerView?.visible,"
              "sourcesActive:window.uiManager?.visualizerView?.sources?.active,"
              "visualizerPressed:document.getElementById('visualizerButton')?.getAttribute('aria-pressed'),"
              "effectsPressed:document.getElementById('effectPipelineButton')?.getAttribute('aria-pressed')})",
              visualizerNavigationDiagnostics);
        }

        const auto spectrumFixtureStarted = evaluate(
            R"JS((() => {
              window.__vstSpectrumReady = false;
              window.__vstSpectrumError = '';
              void (async () => {
                const audio = window.audioManager;
                const manager = window.uiManager.pipelineManager;
                const plugin = window.pluginManager.createPlugin('Band Pass Filter');
                if (!plugin) throw new Error('spectrum fixture plug-in unavailable');
                window.__vstSpectrumPlugin = plugin;
                audio.getCurrentPipeline().push(plugin);
                manager.expandedPlugins.add(plugin);
                await audio.rebuildPipeline();
                const original = window.SpectrumOverlay.attach;
                try {
                  window.SpectrumOverlay.attach = function(target, ui) {
                    const instance = original.call(this, target, ui);
                    if (target.id === plugin.id) window.__vstSpectrumInstance = instance;
                    return instance;
                  };
                  manager.updatePipelineUI(true);
                } finally { window.SpectrumOverlay.attach = original; }
                const instance = window.__vstSpectrumInstance;
                if (!instance || instance.mode !== 'off') throw new Error('initial spectrum mode');
                instance.button.scrollIntoView({ block: 'center' });
                window.__vstSpectrumReady = true;
              })().catch(error => { window.__vstSpectrumError = String(error); });
              return true;
            })())JS", ignored) && ignored == "true";
        const auto spectrumReady = spectrumFixtureStarted && waitForJavascript(
            "window.__vstSpectrumReady === true", kCompletionTimeout);
        const auto afterClicked = spectrumReady && evaluate(
            "(() => { window.__vstSpectrumInstance.button.click(); return true; })()", ignored);
        const auto afterRendered = afterClicked && waitForJavascript(
            "(() => { const s = window.__vstSpectrumInstance; return s?.mode === 'after' && "
            "s.active && s.canvas?.width > 0 && s.levels && Math.max(...s.levels) > -30 && "
            "s.inputLevels === null && s.canvas.getContext('2d').getImageData(0, 0, "
            "s.canvas.width, s.canvas.height).data.some(value => value !== 0); })()", kCompletionTimeout);
        const auto compareClicked = afterRendered && evaluate(
            "(() => { window.__vstSpectrumInstance.button.click(); return true; })()", ignored);
        const auto compareRendered = compareClicked && waitForJavascript(
            "(() => { const s = window.__vstSpectrumInstance; if (s?.mode !== 'compare' || "
            "!s.inputLevels || !s.levels) return false; const difference = "
            "Math.max(...s.inputLevels) - Math.max(...s.levels); return difference > 5.9 && "
            "difference < 6.2 && s.canvas.getContext('2d').getImageData(0, 0, s.canvas.width, "
            "s.canvas.height).data.some(value => value !== 0); })()", kCompletionTimeout);
        const auto offClicked = compareRendered && evaluate(
            "(() => { window.__vstSpectrumInstance.button.click(); return true; })()", ignored);
        spectrumOverlayRendered = offClicked && waitForJavascript(
            "window.__vstSpectrumInstance?.mode === 'off' && window.__vstSpectrumInstance.canvas === null && "
            "window.audioManager.nativePort.spectrumTaps.size === 0", kCompletionTimeout);
        if (!spectrumOverlayRendered) {
          (void)evaluate(
              "JSON.stringify({error:window.__vstSpectrumError, mode:window.__vstSpectrumInstance?.mode, "
              "active:window.__vstSpectrumInstance?.active, levels:!!window.__vstSpectrumInstance?.levels, "
              "before:!!window.__vstSpectrumInstance?.inputLevels, revision:window.audioManager.nativePort.spectrumRevision, "
              "published:window.audioManager.nativePort.spectrumPublishedRevision})", spectrumOverlayDiagnostics);
        }
        (void)evaluate(
            "(() => { const plugin = window.__vstSpectrumPlugin; if (!plugin) return true; "
            "window.SpectrumOverlay.detach(plugin.id); const pipeline = window.audioManager.getCurrentPipeline(); "
            "const index = pipeline.indexOf(plugin); if (index >= 0) pipeline.splice(index, 1); "
            "window.uiManager.pipelineManager.expandedPlugins.delete(plugin); plugin.cleanup?.(); "
            "window.uiManager.pipelineManager.updatePipelineUI(true); "
            "void window.audioManager.rebuildPipeline(); return true; })()", ignored);

        const auto languageFixtureStarted = evaluate(
            "(() => { window.__vstLanguageFixtureReady = false; void (async () => { "
            "await window.uiManager.setLanguagePreference('en', { persist: false }); "
            "const plugin = window.pluginManager.createPlugin('Volume'); "
            "if (!plugin) return; window.__vstLanguagePluginId = plugin.id; "
            "window.audioManager.pipeline.push(plugin); "
            "window.uiManager.pipelineManager.updatePipelineUI(true); "
            "window.__vstLanguageFixtureReady = "
            "document.querySelector('.delete-button')?.title === 'Delete effect' && "
            "document.getElementById('effectCount')?.textContent.includes('effects available'); "
            "})(); return true; })()",
            ignored) && ignored == "true";
        const auto languageFixtureReady = languageFixtureStarted && waitForJavascript(
            "window.__vstLanguageFixtureReady === true", kCompletionTimeout);
        const auto measurementImportStarted = languageFixtureReady && evaluate(
            R"JS((() => {
              window.__vstMeasurementImportReady = false;
              window.__vstMeasurementImportError = '';
              void (async () => {
                const importer = window.__effetuneMeasurementImport;
                if (!importer || importer.maximumBytes !== 134217728) return;
                const plugin = window.pluginManager.createPlugin('Room EQ');
                plugin.channel = 'A';
                window.audioManager.pipeline.push(plugin);
                window.uiManager.pipelineManager.updatePipelineUI(true);
                let invalidRejected = false;
                try {
                  await importer.importText('{}', plugin);
                } catch {
                  invalidRejected = true;
                }
                const measurementId = await importer.importText(JSON.stringify({
                  name: 'Imported WebView Measurement',
                  timestamp: '2026-07-25T00:00:00.000Z',
                  sampleRate: 48000,
                  averageFrequencyResponse: [
                    [20, -1], [100, 0], [1000, 1], [5000, -1], [10000, 0], [20000, -2]
                  ],
                  points: [{
                    pointId: 0,
                    name: 'Center',
                    frequencyResponse: [
                      [20, -1], [100, 0], [1000, 1], [5000, -1], [10000, 0], [20000, -2]
                    ]
                  }]
                }), plugin);
                const option = document.querySelector(
                  `#room-eq-measurement-${plugin.id} option[value="${measurementId}"]`
                );
                const row = document.querySelector(
                  `#room-eq-measurement-${plugin.id}`
                )?.parentElement;
                const importButton = row?.querySelector('.vst-measurement-import');
                const deleteButton = row?.querySelector('.vst-measurement-delete');
                for (let attempt = 0; deleteButton?.disabled && attempt < 50; ++attempt) {
                  await new Promise(resolve => setTimeout(resolve, 10));
                }
                plugin.setParameters({
                  ms0: measurementId,
                  mn0: 'Imported WebView Measurement',
                  ms3: measurementId,
                  mn3: 'Imported WebView Measurement'
                });
                await plugin._renderMeasurement();
                const channelOnlyPlugin = window.pluginManager.createPlugin('Room EQ');
                channelOnlyPlugin.channel = 'A';
                channelOnlyPlugin.setParameters({
                  ms1: measurementId,
                  mn1: 'Imported WebView Measurement'
                });
                window.audioManager.pipeline.push(channelOnlyPlugin);
                const importedUiReady = invalidRejected &&
                  plugin.measurementId === measurementId &&
                  plugin._outputChannelCount === 4 &&
                  plugin.channelMeasurementIds[0] === measurementId &&
                  plugin.channelMeasurementIds[3] === measurementId &&
                  channelOnlyPlugin.measurementId === '' &&
                  channelOnlyPlugin.channelMeasurementIds[1] === measurementId &&
                  document.querySelectorAll('.room-eq-channel-measurement-row').length === 4 &&
                  option?.textContent.includes('Imported WebView Measurement') &&
                  importButton?.textContent === 'Import\u2026' &&
                  deleteButton?.textContent === 'Delete' &&
                  deleteButton.disabled === false;
                deleteButton?.click();
                let confirmation = null;
                for (let attempt = 0; !confirmation && attempt < 50; ++attempt) {
                  await new Promise(resolve => setTimeout(resolve, 10));
                  confirmation = document.querySelector('.vst-measurement-delete-confirm');
                }
                const confirmationReady =
                  document.querySelector('.vst-measurement-delete-dialog p')
                    ?.textContent.includes('Imported WebView Measurement') &&
                  confirmation?.textContent === 'Delete';
                confirmation?.click();
                let measurementDeleted = false;
                for (let attempt = 0; attempt < 100; ++attempt) {
                  await new Promise(resolve => setTimeout(resolve, 10));
                  const store = await plugin._getMeasurementStore(true);
                  if (!await store?.getMeasurement(measurementId) &&
                      deleteButton.disabled && plugin.measurementId === '' &&
                      plugin.channelMeasurementIds.every(id => id !== measurementId) &&
                      plugin.channelMeasurementNames[0] === '' &&
                      plugin.channelMeasurementNames[3] === '' &&
                      channelOnlyPlugin.channelMeasurementIds.every(
                        id => id !== measurementId) &&
                      channelOnlyPlugin.channelMeasurementNames[1] === '') {
                    measurementDeleted = true;
                    break;
                  }
                }
                const measurementSelect = document.querySelector(
                  `#room-eq-measurement-${plugin.id}`
                );
                const deletedOption = document.querySelector(
                  `#room-eq-measurement-${plugin.id} option[value="${measurementId}"]`
                );
                const waitUntil = async (predicate, failure) => {
                  const deadline = performance.now() + 45000;
                  while (!predicate()) {
                    if (performance.now() > deadline) throw new Error(failure);
                    await new Promise(resolve => setTimeout(resolve, 20));
                  }
                };
                const pipeline = window.audioManager.getCurrentPipeline();
                const inactiveKey = pipeline === window.audioManager.pipelineA ? 'pipelineB' : 'pipelineA';
                const previousInactive = window.audioManager[inactiveKey];
                const headphone = window.pluginManager.createPlugin('Headphone EQ');
                const speaker = window.pluginManager.createPlugin('Distortion Correction');
                const otherSpeaker = window.pluginManager.createPlugin('Distortion Correction');
                pipeline.push(headphone, speaker);
                window.audioManager[inactiveKey] = [...(previousInactive || []), otherSpeaker];
                try {
                  window.uiManager.pipelineManager.updatePipelineUI(true);
                  headphone.setParameters({ tp: 8192, pm: 'lin', lt: '256' });
                  await headphone._loadFile(new File(['20 0\n200 6\n1000 0\n20000 -4'], 'headphone.txt'), 'measurement');
                  await headphone._loadFile(new File(['20 0\n20000 0'], 'target.txt'), 'target');
                  await waitUntil(() => headphone._lastDesign?.response && headphone.getWasmAssets().get(0)?.headBlock === 256,
                    'Headphone EQ did not design a correction from the imported curves');
                  const fir = headphone.getWasmAssets().get(0);
                  const taps = new Float32Array(fir.payload, 32);
                  if (taps.length !== 8192 || !taps.every(Number.isFinite) ||
                      !taps.some((value, i) => i !== 4096 && Math.abs(value) > 0.001) ||
                      headphone._packedParameters().fd !== 4096) throw new Error('Incorrect Headphone EQ filter or delay');

                  const select = document.getElementById(`sdc-measurement-${speaker.id}`);
                  const row = select?.parentElement;
                  if (!row?.querySelector('.vst-measurement-import')) throw new Error('No distortion measurement import control');
                  const { text } = await window.__effetuneHostCall('test/distortionMeasurement');
                  if (text) {
                    const id = await importer.importFile(new File([text], 'speaker.json'), speaker);
                    await waitUntil(() => speaker.ms === id && speaker.getWasmAssets().has(0) && select.value === id,
                      'Distortion Correction did not stage the selected measurement');
                    const length = speaker.fl.toLowerCase();
                    const channel = speaker._model.channels.find(entry => entry.on[length] && entry.weights[length]);
                    const { payload } = speaker.getWasmAssets().get(0);
                    const [, channels, frames] = new Uint32Array(payload, 0, 3);
                    const weights = new Float32Array(payload, 32);
                    if (channels !== 16 || !channel || !channel.weights[length].some(value => value !== 0) ||
                        !channel.weights[length].every((value, i) => weights[channel.index * frames + i] === value)) {
                      throw new Error('The staged distortion coefficients do not match the exported model');
                    }
                    otherSpeaker.setParameters({ ms: id, mn: 'Second pipeline' });
                    const deleting = importer.deleteImported(speaker);
                    await waitUntil(() => document.querySelector('.vst-measurement-delete-confirm'),
                      'No distortion measurement delete confirmation');
                    document.querySelector('.vst-measurement-delete-confirm').click();
                    if (!await deleting || speaker.ms || otherSpeaker.ms || speaker.getWasmAssets().has(0))
                      throw new Error('Deleted distortion correction remains in a pipeline');
                  }
                } finally {
                  pipeline.splice(pipeline.indexOf(headphone), 2);
                  window.audioManager[inactiveKey] = previousInactive;
                  for (const effect of [headphone, speaker, otherSpeaker]) effect.cleanup();
                  window.uiManager.pipelineManager.updatePipelineUI(true);
                }
                window.__vstMeasurementImportReady = importedUiReady && confirmationReady &&
                  measurementDeleted && measurementSelect?.value === '' && !deletedOption;
                window.__vstMeasurementImportDiagnostics = {
                  importedUiReady,
                  confirmationReady,
                  measurementDeleted,
                  measurementId: plugin.measurementId,
                  outputChannelCount: plugin._outputChannelCount,
                  channelMeasurementIds: [...plugin.channelMeasurementIds],
                  channelMeasurementNames: [...plugin.channelMeasurementNames],
                  channelRows: document.querySelectorAll(
                    '.room-eq-channel-measurement-row').length,
                  deleteDisabled: deleteButton?.disabled,
                  selectValue: measurementSelect?.value,
                  deletedOptionPresent: !!deletedOption
                };
              })().catch(error => {
                window.__vstMeasurementImportError = String(error?.stack || error);
              });
              return true;
            })())JS",
            ignored) && ignored == "true";
        measurementImportAvailable = measurementImportStarted && waitForJavascript(
            "window.__vstMeasurementImportReady === true",
            kCompletionTimeout);
        if (!measurementImportAvailable) {
          evaluate("JSON.stringify({ error: window.__vstMeasurementImportError, "
                   "details: window.__vstMeasurementImportDiagnostics })",
                   measurementImportDiagnostics);
        }
        const auto irReverbStarted = languageFixtureReady && evaluate(R"JS(
          (() => {
            void (async () => {
              const manager = window.audioManager;
              const originalPipeline = manager.getCurrentPipeline();
              let plugin = window.pluginManager.createPlugin('IR Reverb');
              let panel = plugin.createUI();
              let result;
              try {
                const { saveRoomIr } = await import('./js/ir-library/room-tuning-ir.js');
                const impulse = new Float32Array(4800);
                impulse[48] = 0.5;
                const ir = await saveRoomIr({ channels: [impulse, impulse], sampleRate: 48000 });
                if (!ir) throw new Error('Unable to store the room impulse');
                const room = window.pluginManager.createPlugin('Room Tuning Reverb');
                const speakers = window.pluginManager.createPlugin('Speaker Virtualizer');
                const additions = ['F0 Saturation', 'Harmonic EQ', 'Pitch Correction', 'Tuning Meter']
                  .map(name => window.pluginManager.createPlugin(name));
                const effects = [room, speakers, window.pluginManager.createPlugin('Mode Swap'),
                  window.pluginManager.createPlugin('Swing'), ...additions];
                try {
                  for (const effect of additions) {
                    if (!effect.createUI().querySelector('input')) throw new Error(`Missing controls for ${effect.name}`);
                  }
                  speakers.setSerializedParameters({ ly: '9.1.6' });
                  const layout = speakers.createUI().querySelector('select');
                  if (layout.value !== '9.1.6' || speakers.getSerializableParameters().ly !== layout.value ||
                      [...layout.options].some(option => option.disabled !==
                        (window.SpeakerVirtualizerPlugin.layouts.SPEAKER_VIRTUALIZER_LAYOUTS[option.value].length > 8)) ||
                      await speakers._designAndStage(speakers._designGeneration) || speakers.getWasmAssets().has(0))
                    throw new Error('Unsupported speaker layout was lost, selectable or staged');
                  layout.value = '2.0';
                  layout.dispatchEvent(new Event('change'));
                  manager.updateCurrentPipeline(effects);
                  if (await manager.rebuildPipeline()) throw new Error('New effects pipeline rebuild failed');
                  room.setParameters({ ir, roomName: 'Studio', roomLayout: 'plan' });
                  const deadline = Date.now() + 30000;
                  while (room.appliedRoom?.ir !== ir || speakers._assetState !== 3) {
                    if (room.roomIrStatus.error || speakers._statusState === 'error' || Date.now() >= deadline)
                      throw new Error(`Room and speaker filters: ${room._statusMessage} / ${speakers._statusMessage}`);
                    await new Promise(resolve => setTimeout(resolve, 20));
                  }
                } finally {
                  for (const effect of effects) effect.cleanup();
                }
                manager.updateCurrentPipeline([plugin]);
                if (await manager.rebuildPipeline()) throw new Error('IR pipeline rebuild failed');
                plugin.setParameters({ cr: 'half', dc: true });
                const frames = 106080;
                const channels = 4;
                const frameBytes = channels * 2;
                const buffer = new ArrayBuffer(44 + frames * frameBytes);
                const bytes = new Uint8Array(buffer);
                const header = new DataView(buffer);
                for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']])
                  bytes.set(new TextEncoder().encode(text), offset);
                header.setUint32(4, buffer.byteLength - 8, true);
                header.setUint32(16, 16, true);
                header.setUint16(20, 1, true);
                header.setUint16(22, channels, true);
                header.setUint32(24, 48000, true);
                header.setUint32(28, 48000 * frameBytes, true);
                header.setUint16(32, frameBytes, true);
                header.setUint16(34, 16, true);
                header.setUint32(40, frames * frameBytes, true);
                for (let channel = 0; channel < channels; channel++) {
                  header.setInt16(44 + channel * 2, 24000, true);
                  header.setInt16(44 + (128 + channel) * frameBytes + channel * 2, 4000, true);
                }
                if (!await plugin.importFiles([new File([buffer], 'Mixwright regression IR.wav', { type: 'audio/wav' })]))
                  throw new Error('IR import failed');
                const expectReady = async stage => {
                  const status = panel.querySelector('.ir-reverb-status');
                  const metadata = panel.querySelector('.ir-reverb-metadata');
                  const deadline = Date.now() + 15000;
                  while (status.dataset.state !== 'ready' && Date.now() < deadline)
                    await new Promise(resolve => setTimeout(resolve, 10));
                  if (status.dataset.state !== 'ready' || !status.textContent.includes('Mixwright regression IR.wav') ||
                      !metadata.textContent.includes('4 ch') || !plugin.getEdcGraphData())
                    throw new Error(`${stage}: ${status.textContent} / ${metadata.textContent}`);
                };
                await expectReady('Import');
                const saved = plugin.getSerializableParameters();
                if (!await window.pipelineManager.presetManager.loadPreset({
                  name: 'IR regression preset',
                  pipeline: [{ name: 'IR Reverb', enabled: true, parameters: { ...saved, _uiCollapsed: true } }]
                })) throw new Error('IR preset load failed');
                plugin = manager.getCurrentPipeline().find(effect => effect.name === 'IR Reverb');
                panel = document.querySelector(`.pipeline-item[data-plugin-id="${plugin.id}"]`);
                panel.querySelector('.plugin-name').click();
                await expectReady('Preset restore');
                window.__vstIrProject = { pipelineA: [{
                  id: plugin.id, name: 'IR Reverb', enabled: true,
                  parameters: { ...plugin.getSerializableParameters(), _uiCollapsed: true }
                }], pipelineB: null, currentPipeline: 'A' };
                result = 'ready';
              } catch (error) {
                result = `${error.message} / ${plugin._statusMessage} / ${plugin._metadataText}`;
              } finally {
                plugin.cleanup();
                manager.updateCurrentPipeline(originalPipeline);
                window.uiManager.updatePipelineUI(true);
                await manager.rebuildPipeline();
              }
              window.__vstIrReverbResult = result;
            })().catch(error => { window.__vstIrReverbResult = error.message; });
            return true;
          })()
        )JS", ignored) && ignored == "true";
        irReverbReady = irReverbStarted && waitForJavascript("!!window.__vstIrReverbResult",
            kCompletionTimeout) && evaluate("window.__vstIrReverbResult === 'ready'", ignored) &&
            ignored == "true";
        if (!irReverbReady)
          evaluate("String(window.__vstIrReverbResult)", irReverbDiagnostics);
        const auto upstream213FixtureStarted = languageFixtureReady && evaluate(R"JS(
          (() => {
            window.__vstUpstream213Ready = false;
            window.__vstUpstream213Error = '';
            void (async () => {
              let stage = 'SFZ native folder routing';
              let service, bankId, plugin, sources, renderer;
              let registeredIds = [];
              try {
                const bridge = window.electronAPI?.sfzLibraryV1;
                if (bridge?.apiVersion !== 1) throw new Error('Native SFZ capability unavailable');
                plugin = window.pluginManager.createPlugin('SFZ Note Player');
                if (plugin.constructor.name !== 'SFZNotePlayerPlugin' || plugin.name !== 'SoundFont Note Player')
                  throw new Error('Legacy SFZ Note Player name did not resolve to the current instrument');
                const ui = plugin.createUI();
                const buttons = [...ui.querySelectorAll('button')].map(button => button.textContent);
                if (!buttons.includes('SoundFont Library…'))
                  throw new Error('SFZ library control unavailable');
                stage = 'SFZ browser folder selection';
                service = await plugin._getLibraryService();
                const { NativeSfzLibraryService } = await import('./js/sfz/native-service.js');
                if (!(service instanceof NativeSfzLibraryService) || service.backend)
                  throw new Error('Shared native SFZ library not selected');
                await plugin._openLibraryBrowser();
                const browser = plugin._libraryBrowser;
                if (!browser) throw new Error('SFZ browser unavailable');
                const folderButton = [...browser.element.querySelectorAll('button')]
                  .find(button => button.textContent === 'Import folder…');
                if (!folderButton) throw new Error('Native folder import unavailable');
                folderButton.click();
                const importDeadline = Date.now() + 10000;
                while (folderButton.disabled || browser.element.querySelectorAll('.ir-library-entry').length !== 2) {
                  if (Date.now() >= importDeadline) throw new Error('SFZ browser import did not finish');
                  await new Promise(resolve => setTimeout(resolve, 10));
                }
                const selected = await service.list();
                browser.dispose();
                registeredIds = selected.map(entry => entry.id);
                if (selected.length !== 2) throw new Error('Folder instruments unavailable');
                bankId = selected.find(entry => entry.name === 'instrument.sfz')?.id;
                if (!bankId || !(await service.list()).some(item => item.id === bankId))
                  throw new Error('Selected instrument absent from library');
                const decode = (bytes, rate) => plugin._decodeAudioData(bytes, rate);
                stage = 'SFZ persisted reference and direct file read';
                await window.__effetuneHostCall('sfz/testReopen');
                const reopened = new NativeSfzLibraryService(bridge);
                if (!(await reopened.list()).some(item => item.id === bankId))
                  throw new Error('SFZ reference did not persist');
                const request = { id: bankId, relativePath: 'note.wav', maxBytes: 1024 * 1024 };
                const before = await bridge.readRelative(request);
                await window.__effetuneHostCall('sfz/testUpdateSample');
                const after = await bridge.readRelative(request);
                if (!before.ok || !after.ok || !(after.data instanceof Uint8Array) ||
                    !after.data.some((value, index) => value !== before.data[index]))
                  throw new Error('Edited source sample was not read directly');
                const stats = await bridge.statRelative(request);
                if (!stats.ok || stats.data.channels !== 1 || stats.data.frames !== 256 ||
                    stats.data.sampleRate !== 48000) throw new Error('Native sample header unavailable');
                stage = 'SFZ native asset preparation';
                const prepared = await reopened.prepare(bankId, { decode });
                if (prepared?.regionCount !== 1 || prepared.descriptor.layout !== 0 ||
                    !(prepared.descriptor.payload instanceof ArrayBuffer) || prepared.descriptor.payload.byteLength < 64)
                  throw new Error('Native SFZ source did not prepare an audio asset');
                stage = 'SFZ reference deletion';
                const removedId = bankId;
                for (const id of registeredIds) await service.remove(id);
                registeredIds = [];
                bankId = null;
                await window.__effetuneHostCall('sfz/testReopen');
                const deleted = new NativeSfzLibraryService(bridge);
                if ((await deleted.list()).length !== 0 || await deleted.prepare(removedId, { decode }) !== null)
                  throw new Error('Deleted SFZ reference remains available');
                await window.__effetuneHostCall('sfz/testSourceExists');
                stage = 'Visualizer sources and renderers';
                const { createDefaultLayout, createItem } = await import('./js/visualizer/visualizer-model.js');
                const { VisualizerSources } = await import('./js/visualizer/visualizer-sources.js');
                const { VisualizerRenderer } = await import('./js/visualizer/visualizer-renderer.js');
                const { baseType } = await import('./js/visualizer/visualizer-3d-types.js');
                const layout = createDefaultLayout();
                const analyzers = new Map([
                  ['guitar', 'NoteSpectrogramPlugin'], ['tuning-meter', 'TuningMeterPlugin'],
                  ['rhythm-analyzer-3d', 'RhythmAnalyzerPlugin']
                ]);
                layout.items = [...analyzers.keys()].map(type => createItem(type, 'smoke-' + type));
                sources = new VisualizerSources(window.audioManager);
                sources.setLayout(layout);
                const canvas = document.createElement('canvas');
                canvas.width = 320; canvas.height = 180;
                renderer = new VisualizerRenderer(canvas);
                renderer.draw(layout, sources, null, performance.now() / 1000);
                for (const item of layout.items) {
                  const source = sources.sources.get(sources.itemKeys.get(item.id));
                  const display = renderer.layers.get(item.id)?.display;
                  if (source?.definition.type !== analyzers.get(item.type) ||
                      (display?.analyzer ?? display)?.type !== baseType(item.type))
                    throw new Error(`${item.type} analyzer source or renderer unavailable`);
                }
                stage = 'Edge Fade canvas mask';
                const { applyEdgeFade } = await import('./js/visualizer/visualizer-effects.js');
                const mask = document.createElement('canvas');
                mask.width = canvas.width; mask.height = canvas.height;
                const ctx = canvas.getContext('2d');
                ctx.clearRect(0, 0, canvas.width, canvas.height);
                ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
                applyEdgeFade(ctx, mask, { shape: 'rectangle', top: 1, bottom: 0, left: 0, right: 0 }, 1);
                const topAlpha = ctx.getImageData(160, 0, 1, 1).data[3];
                const bottomAlpha = ctx.getImageData(160, 179, 1, 1).data[3];
                if (topAlpha > 4 || bottomAlpha < 250) throw new Error('Edge Fade mask did not fade item opacity');
                window.__vstUpstream213Ready = true;
              } catch (error) {
                window.__vstUpstream213Error = `${stage}: ${error.message}`;
              } finally {
                renderer?.dispose();
                sources?.dispose();
                for (const id of registeredIds) await service?.remove(id);
                plugin?.cleanup();
              }
            })().catch(error => { window.__vstUpstream213Error = `Fixture cleanup: ${error.message}`; });
            return true;
          })()
        )JS", ignored) && ignored == "true";
        upstream213IntegrationValid = upstream213FixtureStarted && waitForJavascript(
            "window.__vstUpstream213Ready === true || !!window.__vstUpstream213Error",
            kCompletionTimeout) && evaluate("window.__vstUpstream213Ready === true && !window.__vstUpstream213Error", ignored) &&
            ignored == "true";
        if (!upstream213IntegrationValid) {
          evaluate("String(window.__vstUpstream213Error || 'SFZ/Guitar integration check did not complete')",
                   upstream213IntegrationDiagnostics);
        }
        const auto configDialogOpened = languageFixtureReady && evaluate(
            "(() => { document.getElementById('configSettingsButton')?.click(); return true; })()",
            ignored) && ignored == "true" && waitForJavascript(
                "!!document.getElementById('language-select')", kCompletionTimeout);
        const auto settingsCategoriesStarted = configDialogOpened && evaluate(R"JS(
          (() => {
            window.__vstSettingsCategoriesReady = false;
            (async () => {
              const visible = element => !!element?.getClientRects().length &&
                getComputedStyle(element).display !== 'none';
              const buttons = [...document.querySelectorAll('.config-category-button')];
              if (buttons.map(button => button.id).join(',') !==
                  'config-category-general,config-category-startup,config-category-display,config-category-controllers') throw new Error('Settings categories');
              const sections = [...document.querySelectorAll('.config-dialog .device-section')];
              const generalVisible = sections.filter(visible);
              if (generalVisible.length !== 4 || !visible(document.getElementById('language-select')) ||
                  !visible(document.getElementById('theme-select')) ||
                  !visible(document.getElementById('frequency-preview-sound')) ||
                  !visible(document.getElementById('sfz-size-limit'))) throw new Error('General visibility including audition/SFZ');
              const unsupported = [...document.querySelectorAll('.config-category-panel')].filter(
                panel => !['general', 'startup', 'display', 'controllers'].some(category => panel.id === `config-panel-${category}`));
              if (unsupported.some(visible)) throw new Error('Unsupported panel visible');
              const waitFor = async predicate => {
                const deadline = Date.now() + 60000;
                while (!predicate()) {
                  if (Date.now() >= deadline) throw new Error('Settings update did not complete');
                  await new Promise(resolve => setTimeout(resolve, 20));
                }
              };
              const theme = document.getElementById('theme-select');
              const sound = document.getElementById('frequency-preview-sound');
              if ([...sound.options].map(option => option.value).join(',') !== 'sine,bandpassNoise')
                throw new Error('Audition sound choices');
              for (const value of ['bandpassNoise', 'sine']) {
                sound.value = value;
                sound.dispatchEvent(new Event('change', { bubbles: true }));
                await waitFor(() => window.appConfig.frequencyPreviewSound === value);
              }
              const sfzLimit = document.getElementById('sfz-size-limit');
              if ([...sfzLimit.options].map(option => option.value).join(',') !== '64,128,256,512,1024')
                throw new Error('SFZ bank size choices');
              for (const value of ['1024', '256']) {
                sfzLimit.value = value;
                sfzLimit.dispatchEvent(new Event('change', { bubbles: true }));
                await waitFor(() => window.appConfig.sfzMaxSizeMiB === Number(value));
              }
              if ([...theme.options].map(option => option.value).join(',') !==
                  'graphite,paper,midnight,ember,mint') throw new Error('Theme choices');
              for (const value of ['paper', 'midnight', 'ember', 'mint', 'graphite']) {
                theme.value = value;
                theme.dispatchEvent(new Event('change', { bubbles: true }));
                await waitFor(() => document.documentElement.dataset.theme === value);
                if (window.appConfig.theme !== value) throw new Error('Theme config not published');
                const expectedScheme = ['paper', 'mint'].includes(value) ? 'light' : 'dark';
                if (getComputedStyle(document.querySelector('.vst-os-control select')).colorScheme !==
                    expectedScheme) throw new Error('Native controls ignore theme');
              }
              document.getElementById('config-category-startup').click();
              if (!visible(document.getElementById('startup-view-effects')) ||
                  !visible(document.getElementById('startup-view-visualizer')) ||
                  document.getElementById('startup-view-browser') ||
                  visible(document.getElementById('startup-view-library')) ||
                  visible(document.getElementById('pl-last')) || visible(document.getElementById('auto-launch')))
                throw new Error('Startup visibility');
              document.getElementById('startup-view-visualizer').dispatchEvent(new Event('change', { bubbles: true }));
              await waitFor(() => window.appConfig.startupView === 'visualizer');
              document.getElementById('startup-view-effects').dispatchEvent(new Event('change', { bubbles: true }));
              await waitFor(() => window.appConfig.startupView === 'effects');
              document.getElementById('config-category-display').click();
              const display = document.getElementById('spectrum-overlay-display');
              if (!visible(display) || visible(document.getElementById('spectrum-overlay-quality')) ||
                  visible(document.getElementById('visual-sync'))) throw new Error('Display visibility');
              const columnMode = document.getElementById('pipeline-column-mode');
              const hdr = document.getElementById('visualizer-hdr');
              if (!visible(columnMode) || !visible(hdr)) throw new Error('Column/HDR visibility');
              for (const value of ['manual', 'auto']) {
                columnMode.value = value;
                columnMode.dispatchEvent(new Event('change', { bubbles: true }));
                await waitFor(() => window.appConfig.pipelineColumnMode === value);
              }
              const initialHdr = hdr.checked;
              hdr.checked = !initialHdr;
              hdr.dispatchEvent(new Event('change', { bubbles: true }));
              if (localStorage.getItem('effetune_visualizer_hdr') !== String(!initialHdr))
                throw new Error('HDR preference persistence');
              hdr.checked = initialHdr;
              hdr.dispatchEvent(new Event('change', { bubbles: true }));
              for (const value of ['peakHold', 'instant']) {
                display.value = value;
                display.dispatchEvent(new Event('change', { bubbles: true }));
                await waitFor(() => window.appConfig.spectrumOverlayPeakHold === (value === 'peakHold'));
                if (window.SpectrumOverlay.quality !== 'normal') throw new Error('Unsupported spectrum quality');
              }
              document.getElementById('config-category-controllers').click();
              if (visible(document.getElementById('config-panel-general')) ||
                  !visible(document.getElementById('physical-control-section')) ||
                  !visible(document.getElementById('controller-mapping-btn'))) throw new Error('Controllers visibility');
              document.getElementById('controller-mapping-btn').click();
              const deadline = Date.now() + 60000;
              while (!visible(document.querySelector('.midi-mapping-dialog'))) {
                if (Date.now() >= deadline) throw new Error('Mapping entry did not open dialog');
                await new Promise(resolve => setTimeout(resolve, 20));
              }
              const manager = window.midiControllerManager;
              if (!visible(document.querySelector('.midi-mapping-dialog'))) throw new Error('Mapping dialog unavailable');
              const dialog = document.querySelector('.midi-mapping-dialog');
              const backdrop = dialog.closest('.library-dialog-backdrop');
              const backdropRect = backdrop.getBoundingClientRect();
              const dialogRect = dialog.getBoundingClientRect();
              // Fixed CSS layout fills the client viewport, excluding scrollbars.
              const viewportWidth = document.documentElement.clientWidth;
              const viewportHeight = document.documentElement.clientHeight;
              if (getComputedStyle(backdrop).position !== 'fixed' ||
                  Math.abs(backdropRect.left) > 1 || Math.abs(backdropRect.top) > 1 ||
                  Math.abs(backdropRect.width - viewportWidth) > 1 ||
                  Math.abs(backdropRect.height - viewportHeight) > 1) throw new Error(
                    'Mapping backdrop is not viewport modal: ' + JSON.stringify({
                      position: getComputedStyle(backdrop).position,
                      rect: backdropRect.toJSON(), viewport: { width: viewportWidth, height: viewportHeight }
                    }));
              if (dialogRect.left < 0 || dialogRect.top < 0 || dialogRect.right > viewportWidth ||
                  dialogRect.bottom > viewportHeight ||
                  Math.abs(dialogRect.left + dialogRect.width / 2 - viewportWidth / 2) > 2 ||
                  Math.abs(dialogRect.top + dialogRect.height / 2 - viewportHeight / 2) > 2) throw new Error('Mapping dialog is not centered in viewport');
              if (document.elementFromPoint(5, 5) !== backdrop || !dialog.contains(document.elementFromPoint(
                  dialogRect.left + dialogRect.width / 2, dialogRect.top + 12))) throw new Error('Mapping modal does not block background');
              const body = dialog.querySelector('.library-properties-body');
              const header = dialog.querySelector('.library-properties-head');
              const close = dialog.querySelector('.library-properties-head:last-child button');
              if (!['auto', 'scroll'].includes(getComputedStyle(body).overflowY) ||
                  !visible(header) || !visible(close) ||
                  getComputedStyle(dialog).display !== 'grid') throw new Error('Mapping scroll body or fixed controls unavailable');
              const targets = manager.dialog.createSelect();
              manager.dialog.populateParameterSelect(targets, '_global', { param: 'preset', element: 0 });
              if ([...targets.options].map(option => option.value).join(',') !==
                  'masterBypass:0,abToggle:0,preset:0' || targets.value !== 'preset:0') throw new Error('Preset target unavailable');
              body.prepend(targets);
              targets.focus();
              const pressTargetKey = key => targets.dispatchEvent(new KeyboardEvent('keydown', {
                key, bubbles: true, cancelable: true
              }));
              pressTargetKey('Enter');
              const list = document.querySelector('.standard-select-list:not([hidden])');
              if (!visible(list)) throw new Error('Mapping target dropdown unavailable');
              const listRect = list.getBoundingClientRect();
              if (!list.contains(document.elementFromPoint(listRect.left + listRect.width / 2,
                  listRect.top + Math.min(12, listRect.height / 2)))) throw new Error('Mapping dropdown is behind modal');
              const initialOption = targets.getAttribute('aria-activedescendant');
              pressTargetKey('ArrowDown');
              const nextOption = targets.getAttribute('aria-activedescendant');
              if (!initialOption || !nextOption || nextOption === initialOption) throw new Error('Mapping target did not move');
              pressTargetKey('Escape');
              if (!list.hidden || !visible(dialog) || targets.value !== 'preset:0') throw new Error('Mapping target did not cancel');
              targets.remove();
              await manager.dialog.close();
              document.getElementById('close-btn').click();
              await window.electronIntegration.showConfigDialog();
              if (document.getElementById('config-category-controllers').getAttribute('aria-current') !== 'true' ||
                  !visible(document.getElementById('physical-control-section'))) throw new Error('Category not restored');
              document.getElementById('config-category-general').click();
              if (!visible(document.getElementById('language-select')) ||
                  visible(document.getElementById('physical-control-section'))) throw new Error('General return');
              window.__vstSettingsCategoriesReady = true;
            })().catch(error => { window.__vstSettingsCategoriesError = String(error); });
            return true;
          })()
        )JS", ignored) && ignored == "true";
        configDialogCategoriesValid = settingsCategoriesStarted && waitForJavascript(
            "window.__vstSettingsCategoriesReady === true || !!window.__vstSettingsCategoriesError",
            kCompletionTimeout) && evaluate("window.__vstSettingsCategoriesReady === true", ignored) &&
            ignored == "true";
        if (!configDialogCategoriesValid) {
          evaluate("String(window.__vstSettingsCategoriesError || 'Settings check did not complete')",
                   configDialogDiagnostics);
        }
        const auto languageChangeStarted = configDialogOpened && evaluate(
            "(() => { const select = document.getElementById('language-select'); "
            "if (!select) return false; select.value = 'ja'; "
            "select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()",
            ignored) && ignored == "true";
        languageChangedImmediately = languageChangeStarted && waitForJavascript(
            "window.uiManager?.userLanguage === 'ja' && "
            "document.getElementById('config-title')?.textContent === '\u8a2d\u5b9a' && "
            "document.getElementById('configSettingsButton')?.textContent === '\u8a2d\u5b9a' && "
            "document.querySelector('.delete-button')?.title === "
            "'\u30a8\u30d5\u30a7\u30af\u30c8\u3092\u524a\u9664' && "
            "document.getElementById('effectCount')?.textContent.includes("
            "'\u7a2e\u985e\u306e\u30a8\u30d5\u30a7\u30af\u30c8\u304c\u5229\u7528\u53ef\u80fd')",
            kCompletionTimeout);
        if (configDialogOpened) {
          evaluate("document.getElementById('close-btn')?.click(); true", ignored);
        }

        const auto aboutStarted = languageChangedImmediately && evaluate(
            "(() => { const menu = document.getElementById('settingsMenu'); "
            "document.getElementById('settingsMenuButton')?.click(); "
            "const about = document.getElementById('aboutSettingsButton'); "
            "if (!menu?.classList.contains('show') || "
            "about?.textContent !== '\u30a2\u30d7\u30ea\u306b\u3064\u3044\u3066') "
            "return false; about.click(); return !menu.classList.contains('show'); })()",
            ignored) && ignored == "true";
        const auto aboutOpened = aboutStarted && waitForJavascript(
            "(() => { const dialog = document.querySelector('.about-dialog'); "
            "return dialog?.querySelector('h2')?.textContent === 'EffeTune Mixwright' && "
            "dialog?.querySelector('.about-version')?.textContent === 'Version test' && "
            "dialog?.querySelector('.about-description')?.textContent === "
            "'Multi-Effect Audio Plug-in for DAWs' && "
            "!!document.getElementById('vst-third-party-notices-button'); })()",
            kCompletionTimeout);
        const auto noticesStarted = aboutOpened && evaluate(
            "document.getElementById('vst-third-party-notices-button')?.click(); true", ignored) &&
            ignored == "true";
        aboutNoticesReachable = noticesStarted && waitForJavascript(
            "(() => { const text = document.querySelector("
            "'.vst-third-party-notices-content')?.textContent || ''; "
            "return text.startsWith('EffeTune Mixwright - Third-Party Notices') && "
            "text.trimEnd().endsWith("
            "'VST is a registered trademark of Steinberg Media Technologies GmbH.'); })()",
            kCompletionTimeout);
        if (aboutOpened) {
          evaluate("document.getElementById('vst-third-party-notices-close')?.click(); "
                   "document.querySelector('.about-dialog #close-button')?.click(); true",
                   ignored);
        }

        const auto appHelpStarted = aboutNoticesReachable && evaluate(
            "(() => { const menu = document.getElementById('settingsMenu'); "
            "document.getElementById('settingsMenuButton')?.click(); "
            "const help = document.getElementById('helpSettingsButton'); "
            "if (!menu?.classList.contains('show') || help?.textContent !== '\u30d8\u30eb\u30d7') "
            "return false; help.click(); return !menu.classList.contains('show'); })()",
            ignored) && ignored == "true";
        const auto appHelpDeadline =
            std::chrono::steady_clock::now() + kCompletionTimeout;
        while (smokeState.externalAppHelpCalls.load(std::memory_order_relaxed) == 0 &&
               std::chrono::steady_clock::now() < appHelpDeadline) {
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }

        const auto githubStarted = appHelpStarted && evaluate(
            "(() => { const menu = document.getElementById('settingsMenu'); "
            "document.getElementById('settingsMenuButton')?.click(); "
            "const github = document.getElementById('githubSettingsButton'); "
            "if (!menu?.classList.contains('show') || github?.textContent !== 'GitHub') "
            "return false; github.click(); return !menu.classList.contains('show'); })()",
            ignored) && ignored == "true";
        const auto githubDeadline =
            std::chrono::steady_clock::now() + kCompletionTimeout;
        while (smokeState.externalGitHubCalls.load(std::memory_order_relaxed) == 0 &&
               std::chrono::steady_clock::now() < githubDeadline) {
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }

        const auto productionDocumentationTarget = githubStarted &&
            smokeState.externalAppHelpCalls.load(std::memory_order_relaxed) == 1 && evaluate(
            "window.uiManager?.getLocalizedDocPath('/plugins/analyzer#level-meter') === "
            "'https://effetune.frieve.com/docs/i18n/ja/plugins/analyzer.html#level-meter'",
            ignored) && ignored == "true";
        const auto externalHelpStarted = productionDocumentationTarget && evaluate(
            "(() => { const item = document.querySelector('.pipeline-item[data-plugin-id=\"' + "
            "window.__vstLanguagePluginId + '\"]'); const help = item?.querySelector('.help-button'); "
            "if (!help) return false; help.click(); return true; })()",
            ignored) && ignored == "true";
        const auto externalHelpDeadline =
            std::chrono::steady_clock::now() + kCompletionTimeout;
        while (smokeState.externalHelpCalls.load(std::memory_order_relaxed) == 0 &&
               std::chrono::steady_clock::now() < externalHelpDeadline) {
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        const auto remappedExternalHelpStarted = externalHelpStarted &&
            smokeState.externalHelpCalls.load(std::memory_order_relaxed) == 1 && evaluate(
            "window.electronAPI.openExternalUrl("
            "'https://effetune-mixwright.localhost/docs/i18n/ja/plugins/"
            "analyzer.md#level-meter'); true",
            ignored) && ignored == "true";
        const auto remappedExternalHelpDeadline =
            std::chrono::steady_clock::now() + kCompletionTimeout;
        while (smokeState.remappedExternalHelpCalls.load(std::memory_order_relaxed) == 0 &&
               std::chrono::steady_clock::now() < remappedExternalHelpDeadline) {
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        const auto externalAiStarted = remappedExternalHelpStarted &&
            smokeState.remappedExternalHelpCalls.load(std::memory_order_relaxed) == 1 && evaluate(
            "(() => { const item = document.querySelector('.pipeline-item[data-plugin-id=\"' + "
            "window.__vstLanguagePluginId + '\"]'); const ai = item?.querySelector('.ai-button'); "
            "if (!ai) return false; ai.click(); "
            "const text = document.querySelector('.ai-dialog textarea'); "
            "const chat = document.querySelector('.ai-dialog-button'); "
            "if (!text || !chat) return false; text.value = 'How does it work?'; chat.click(); "
            "return true; })()",
            ignored) && ignored == "true";
        const auto externalAiDeadline =
            std::chrono::steady_clock::now() + kCompletionTimeout;
        while (smokeState.externalAiCalls.load(std::memory_order_relaxed) == 0 &&
               std::chrono::steady_clock::now() < externalAiDeadline) {
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        externalLinksRouted = appHelpStarted && githubStarted && externalHelpStarted &&
            remappedExternalHelpStarted && externalAiStarted &&
            smokeState.externalAppHelpCalls.load(std::memory_order_relaxed) == 1 &&
            smokeState.externalGitHubCalls.load(std::memory_order_relaxed) == 1 &&
            smokeState.externalHelpCalls.load(std::memory_order_relaxed) == 1 &&
            smokeState.remappedExternalHelpCalls.load(std::memory_order_relaxed) == 1 &&
            smokeState.externalAiCalls.load(std::memory_order_relaxed) == 1 &&
            smokeState.invalidExternalDocumentationCalls.load(std::memory_order_relaxed) == 0;

        const auto bypassCallsBefore =
            smokeState.masterBypassCalls.load(std::memory_order_relaxed);
        const auto clickedMasterToggle = evaluate(
            "(() => { const button = document.querySelector('.toggle-button.master-toggle'); "
            "button?.click(); return !!button; })()",
            ignored);
        const auto bypassDeadline = std::chrono::steady_clock::now() + kCompletionTimeout;
        while (smokeState.masterBypassCalls.load(std::memory_order_relaxed) <= bypassCallsBefore &&
               std::chrono::steady_clock::now() < bypassDeadline) {
          pumpMessages();
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        masterToggleReachedNative = clickedMasterToggle &&
            smokeState.masterBypassCalls.load(std::memory_order_relaxed) > bypassCallsBefore &&
            smokeState.lastMasterBypass.load(std::memory_order_relaxed);

        const auto selectedSingleColumn = evaluate(
            "(() => { const columns = window.pipelineManager?.core?.columnManager; "
            "if (!columns || columns.getCurrentColumns() !== 2) return false; "
            "columns.updatePipelineColumns(1); "
            "document.body.style.minHeight = `${window.innerHeight + 100}px`; "
            "return true; })()",
            ignored);
        defaultViewportFits = selectedSingleColumn && ignored == "true" && waitForJavascript(
            "(() => { const viewport = document.scrollingElement; "
            "return viewport.scrollHeight > viewport.clientHeight && "
            "viewport.scrollWidth <= viewport.clientWidth; })()",
            kCompletionTimeout);

        const auto markerInstalled = evaluate(
            "window.__vstReattachMarker = 'preserved'; true", ignored) && ignored == "true";
        const auto irProjectStaged = irReverbReady && evaluate(
            "void window.__effetuneHostCall('test/stageIrProject', window.__vstIrProject)"
            ".then(result => { window.__vstIrProjectStaged = result.ok; }); true",
            ignored) && ignored == "true" && waitForJavascript(
                "window.__vstIrProjectStaged === true", kCompletionTimeout);
        const auto checkRestoredIr = [&]() {
          const auto panelOpened = evaluate(
              "(() => { const item = [...document.querySelectorAll('.pipeline-item')].find("
              "candidate => candidate.querySelector('.plugin-name')?.textContent === 'IR Reverb'); "
              "item?.querySelector('.plugin-name').click(); return !!item; })()", ignored);
          const auto ready = panelOpened && ignored == "true" && waitForJavascript(
              "document.querySelector('.ir-reverb-status')?.dataset.state === 'ready' && "
              "document.querySelector('.ir-reverb-metadata')?.textContent.includes('Mixwright regression IR.wav') && "
              "!!window.audioManager.getCurrentPipeline().find(plugin => plugin.name === 'IR Reverb')?.getEdcGraphData()",
              kCompletionTimeout);
          if (!ready)
            evaluate("JSON.stringify({ status: document.querySelector('.ir-reverb-status')?.textContent, "
                     "metadata: document.querySelector('.ir-reverb-metadata')?.textContent })",
                     irReverbDiagnostics);
          return ready;
        };
        const auto hostInfoCallsBeforeReattach =
            smokeState.hostInfoCalls.load(std::memory_order_relaxed);
        const auto rebuildCallsBeforeReattach =
            smokeState.pipelineRebuildCalls.load(std::memory_order_relaxed);
        const auto replacementParent = createParent();
        const auto parentHandleChanged =
            replacementParent != nullptr && replacementParent != parent;
        smokeState.pipelineStateRead.store(false, std::memory_order_release);
        webView.detach(&firstEditorOwner);
        smokeState.engineSampleRate.store(44100, std::memory_order_relaxed);
        editorOwnershipRespected = !webView.isAttachedTo(&firstEditorOwner) &&
            editorOwnershipRespected;
        DestroyWindow(parent);
        parent = replacementParent;
        activeEditorOwner = &secondEditorOwner;
        if (parentHandleChanged &&
            webView.attach(activeEditorOwner, parent,
                           effetune::vst::plugin::kDefaultEditorWidth,
                           effetune::vst::plugin::kDefaultEditorHeight)) {
          ShowWindow(parent, SW_SHOWNOACTIVATE);
          const auto child = GetWindow(parent, GW_CHILD);
          // A delayed removed() from the old IPlugView must not detach the new one.
          webView.detach(&firstEditorOwner);
          editorOwnershipRespected = !webView.isAttachedTo(&firstEditorOwner) &&
              webView.isAttachedTo(activeEditorOwner) && editorOwnershipRespected;
          reattachedWithFreshWebView = child != nullptr && GetParent(child) == parent &&
              markerInstalled && waitForJavascript(
                  "window.__vstReattachMarker === undefined && "
                  "window.app?.initialized === true && "
                  "Object.keys(window.pluginManager?.pluginClasses || {}).length >= 60",
                  kCompletionTimeout) &&
              smokeState.hostInfoCalls.load(std::memory_order_relaxed) >
                  hostInfoCallsBeforeReattach &&
              smokeState.pipelineRebuildCalls.load(std::memory_order_relaxed) ==
                  rebuildCallsBeforeReattach;
          if (reattachedWithFreshWebView && irProjectStaged) {
            reopenedIrReverbReady = checkRestoredIr();
          }
        }

        if (reattachedWithFreshWebView) {
          const auto recoveryParent = createParent();
          const auto recoveryParentHandleChanged =
              recoveryParent != nullptr && recoveryParent != parent;
          DestroyWindow(parent);
          parent = recoveryParent;
          const auto hostInfoCallsBeforeRecovery =
              smokeState.hostInfoCalls.load(std::memory_order_relaxed);
          const auto rebuildCallsBeforeRecovery =
              smokeState.pipelineRebuildCalls.load(std::memory_order_relaxed);
          smokeState.pipelineStateRead.store(false, std::memory_order_release);
          activeEditorOwner = &thirdEditorOwner;
          if (recoveryParentHandleChanged &&
              webView.attach(activeEditorOwner, parent,
                             effetune::vst::plugin::kDefaultEditorWidth,
                             effetune::vst::plugin::kDefaultEditorHeight)) {
            ShowWindow(parent, SW_SHOWNOACTIVATE);
            const auto child = GetWindow(parent, GW_CHILD);
            webView.detach(&secondEditorOwner);
            editorOwnershipRespected = !webView.isAttachedTo(&secondEditorOwner) &&
                webView.isAttachedTo(activeEditorOwner) && editorOwnershipRespected;
            recoveredAfterParentDestruction = child != nullptr && GetParent(child) == parent &&
                waitForJavascript(
                    "window.app?.initialized === true && "
                    "Object.keys(window.pluginManager?.pluginClasses || {}).length >= 60",
                    kCompletionTimeout) &&
                smokeState.hostInfoCalls.load(std::memory_order_relaxed) >
                    hostInfoCallsBeforeRecovery &&
                smokeState.pipelineRebuildCalls.load(std::memory_order_relaxed) ==
                    rebuildCallsBeforeRecovery;
          }
        }

        // Every reattachment above reopens before the replacement WebView has
        // finished starting, which is the one case attach() is allowed to reuse
        // it. Let it become fully ready first, so this covers the other case: a
        // WebView whose controller was created under the previous parent must be
        // rebuilt rather than reparented, or some hosts show a blank editor on
        // the second open.
        if (recoveredAfterParentDestruction) {
          webView.detach(&thirdEditorOwner);
          // sessionStorage is the discriminator that matters here: it belongs to
          // the WebView's browsing context, so it survives a navigation but not a
          // replacement. A document-level marker would prove nothing, because
          // navigating a reused WebView clears that too.
          std::string idleMarker;
          const auto replacementFinishedLoading = waitForJavascript(
              "window.app?.initialized === true", kCompletionTimeout) &&
              evaluate("sessionStorage.setItem('vstIdleReopenProbe', 'stale'); "
                       "sessionStorage.getItem('vstIdleReopenProbe') === 'stale'",
                       idleMarker) &&
              idleMarker == "true";
          const auto idleParent = createParent();
          const auto idleParentHandleChanged =
              idleParent != nullptr && idleParent != parent;
          DestroyWindow(parent);
          parent = idleParent;
          smokeState.pipelineStateRead.store(false, std::memory_order_release);
          activeEditorOwner = &fourthEditorOwner;
          if (replacementFinishedLoading && idleParentHandleChanged &&
              webView.attach(activeEditorOwner, parent,
                             effetune::vst::plugin::kDefaultEditorWidth,
                             effetune::vst::plugin::kDefaultEditorHeight)) {
            ShowWindow(parent, SW_SHOWNOACTIVATE);
            const auto child = GetWindow(parent, GW_CHILD);
            reopenedReadyEditorWasRebuilt = child != nullptr &&
                GetParent(child) == parent &&
                waitForJavascript(
                    "sessionStorage.getItem('vstIdleReopenProbe') === null && "
                    "window.app?.initialized === true && "
                    "Object.keys(window.pluginManager?.pluginClasses || {}).length >= 60",
                    kCompletionTimeout);
            if (reopenedReadyEditorWasRebuilt && reopenedIrReverbReady) {
              reopenedIrReverbReady = checkRestoredIr();
              for (auto attempt = 0; attempt < 3 && reopenedIrReverbReady; ++attempt) {
                webView.detach(activeEditorOwner);
                reopenedIrReverbReady = webView.attach(
                    activeEditorOwner, parent,
                    effetune::vst::plugin::kDefaultEditorWidth,
                    effetune::vst::plugin::kDefaultEditorHeight) &&
                    waitForJavascript("window.app?.initialized === true", kCompletionTimeout) &&
                    checkRestoredIr();
              }
            }
          }
        }
      }
    }
    webView.detach(activeEditorOwner);
    editorOwnershipRespected = !webView.isAttachedTo(activeEditorOwner) &&
        editorOwnershipRespected;
    webViewProfile.captureChildProcesses();
  }
  if (parent != nullptr && IsWindow(parent) != FALSE) {
    std::error_code setupError;
    const auto tempRoot = std::filesystem::temp_directory_path(setupError);
    auto normalizedTempRoot = tempRoot.lexically_normal();
    if (!normalizedTempRoot.has_filename()) {
      normalizedTempRoot = normalizedTempRoot.parent_path();
    }
    const auto missingStartupRoot =
        normalizedTempRoot / (L"effetune-webview-missing-startup-" +
                              std::to_wstring(GetCurrentProcessId()) + L"-" +
                              std::to_wstring(GetTickCount64()));
    bool fixtureCreated = false;
    if (setupError || tempRoot.empty() || !tempRoot.is_absolute() ||
        normalizedTempRoot.empty() ||
        missingStartupRoot.lexically_normal().parent_path() != normalizedTempRoot) {
      setupError = std::make_error_code(std::errc::invalid_argument);
    } else if (std::filesystem::create_directories(missingStartupRoot / L"js",
                                                    setupError)) {
      fixtureCreated = true;
      std::filesystem::create_directories(missingStartupRoot / L"css", setupError);
      for (const auto *relative : {"effetune.html", "css/effetune.css", "css/effetune-theme.css",
                                   "vst-bootstrap.js", "js/app.js"}) {
        std::ofstream file(missingStartupRoot / relative, std::ios::binary);
        if (!file) {
          setupError = std::make_error_code(std::errc::io_error);
          break;
        }
      }
    } else if (!setupError) {
      setupError = std::make_error_code(std::errc::file_exists);
    }
    if (!setupError) {
      std::error_code probeError;
      for (const auto *relative : {"effetune.html", "css/effetune.css", "css/effetune-theme.css",
                                   "vst-bootstrap.js", "js/app.js"}) {
        if (!std::filesystem::is_regular_file(missingStartupRoot / relative,
                                              probeError)) {
          setupError = probeError ? probeError
                                  : std::make_error_code(std::errc::io_error);
          break;
        }
      }
      if (!setupError &&
          std::filesystem::exists(missingStartupRoot / L"js/startup.js",
                                  probeError)) {
        setupError = std::make_error_code(std::errc::file_exists);
      } else if (!setupError && probeError) {
        setupError = probeError;
      }
    }
    if (!setupError) {
      missingResourceFixtureReady = true;
    } else {
      std::cerr << "Could not prepare the startup.js-missing WebView fixture";
      if (setupError) std::cerr << ": " << setupError.message();
      std::cerr << "\n";
    }
    if (fixtureCreated && !missingResourceFixtureReady) {
      std::error_code cleanupError;
      std::filesystem::remove_all(missingStartupRoot, cleanupError);
      if (cleanupError) {
        missingResourceFixtureCleanupSucceeded = false;
        std::cerr << "Could not clean up the startup.js-missing WebView fixture: "
                  << cleanupError.message() << "\n";
      }
    }
    if (missingResourceFixtureReady) {
      int fallbackOwner = 0;
      {
        effetune::vst::WebViewHost fallbackWebView(
            [](const std::string_view) { return R"({"ok":true})"; },
            missingStartupRoot,
            false);
        if (fallbackWebView.attach(
                &fallbackOwner, parent,
                effetune::vst::plugin::kDefaultEditorWidth,
                effetune::vst::plugin::kDefaultEditorHeight)) {
          ShowWindow(parent, SW_SHOWNOACTIVATE);
          const auto deadline =
              std::chrono::steady_clock::now() + kCompletionTimeout;
          while (!missingResourceGuidanceShown &&
                 std::chrono::steady_clock::now() < deadline) {
            std::string result;
            missingResourceGuidanceShown = evaluateWebView(
                fallbackWebView,
                "document.documentElement.dataset.effetuneLoadError === "
                "'missing-assets' && document.body?.innerText.includes("
                "'Reinstall the complete EffeTune Mixwright plug-in bundle')",
                result) && result == "true";
            pumpMessages();
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
          }
          fallbackWebView.detach(&fallbackOwner);
        }
      }
      std::error_code cleanupError;
      std::filesystem::remove_all(missingStartupRoot, cleanupError);
      if (cleanupError) {
        missingResourceFixtureCleanupSucceeded = false;
        std::cerr << "Could not clean up the startup.js-missing WebView fixture: "
                  << cleanupError.message() << "\n";
      }
    }
    webViewProfile.captureChildProcesses();
  }
  // An invalid runtime path must surface the loader's creation failure directly,
  // without waiting for the watchdog or claiming that a browser started.
  bool runtimeFailureDiagnosed = false;
  {
    constexpr wchar_t browserFolderVariable[] = L"WEBVIEW2_BROWSER_EXECUTABLE_FOLDER";
    const auto stalledParent = createParent();
    if (stalledParent != nullptr &&
        SetEnvironmentVariableW(browserFolderVariable,
                                L"C:\\effetune-nonexistent-webview2-runtime") != FALSE) {
      int stalledOwner = 0;
      {
        effetune::vst::WebViewHost stalled(
            [](const std::string_view) { return R"({"ok":true})"; },
            std::filesystem::path(EFFETUNE_WEBVIEW_ASSET_DIR), false);
        if (stalled.attach(&stalledOwner, stalledParent,
                           effetune::vst::plugin::kDefaultEditorWidth,
                           effetune::vst::plugin::kDefaultEditorHeight)) {
          ShowWindow(stalledParent, SW_SHOWNOACTIVATE);
          const auto deadline = std::chrono::steady_clock::now() + kCompletionTimeout;
          while (!runtimeFailureDiagnosed &&
                 stalled.status() != effetune::vst::WebViewStatus::initialisationTimedOut &&
                 std::chrono::steady_clock::now() < deadline) {
            // Dispatch everything, including the null-window WM_TIMER the editor
            // watchdog relies on.
            MSG message{};
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
              TranslateMessage(&message);
              DispatchMessageW(&message);
            }
            const auto diagnostic =
                FindWindowExW(stalledParent, nullptr, L"EDIT", nullptr);
            if (diagnostic != nullptr) {
              std::wstring text(4096, L'\0');
              const auto length = GetWindowTextW(diagnostic, text.data(),
                                                 static_cast<int>(text.size()));
              text.resize(static_cast<std::size_t>(length));
              runtimeFailureDiagnosed =
                  stalled.status() ==
                      effetune::vst::WebViewStatus::runtimeUnavailable &&
                  !stalled.loaded() &&
                  text.find(L"EFFETUNE-UI-RUNTIME") != std::wstring::npos &&
                  text.find(L"Install or repair") != std::wstring::npos;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
          }
        }
        stalled.detach(&stalledOwner);
      }
      (void)SetEnvironmentVariableW(browserFolderVariable, nullptr);
    }
    if (stalledParent != nullptr) {
      DestroyWindow(stalledParent);
    }
    webViewProfile.captureChildProcesses();
  }

  // A valid runtime still needs its owner STA to dispatch completion callbacks.
  // Deliberately pause that loop to exercise a real pending operation, then
  // verify both the timeout guidance and recovery when dispatch resumes.
  bool initialisationTimeoutDiagnosed = false;
  bool delayedInitialisationRecovered = false;
  {
    const auto delayedParent = createParent();
    if (delayedParent != nullptr) {
      int delayedOwner = 0;
      {
        effetune::vst::WebViewHost delayed(
            [](const std::string_view) { return R"({"ok":true})"; },
            std::filesystem::path(EFFETUNE_WEBVIEW_ASSET_DIR), false);
        if (delayed.attach(&delayedOwner, delayedParent, 900, 650)) {
          std::this_thread::sleep_for(
              effetune::vst::kWebViewInitialisationTimeout + std::chrono::seconds(1));
          delayed.serviceInitialisation();
          const auto diagnostic = FindWindowExW(delayedParent, nullptr, L"EDIT", nullptr);
          std::wstring text(4096, L'\0');
          if (diagnostic != nullptr) {
            const auto length = GetWindowTextW(diagnostic, text.data(),
                                               static_cast<int>(text.size()));
            text.resize(static_cast<std::size_t>(length));
          }
          initialisationTimeoutDiagnosed =
              delayed.status() == effetune::vst::WebViewStatus::initialisationTimedOut &&
              text.find(L"EFFETUNE-UI-TIMEOUT") != std::wstring::npos &&
              text.find(L"repair the Microsoft Edge WebView2 Runtime") != std::wstring::npos;
          const auto deadline = std::chrono::steady_clock::now() + kCompletionTimeout;
          while (delayed.status() != effetune::vst::WebViewStatus::ready &&
                 std::chrono::steady_clock::now() < deadline) {
            MSG message{};
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
              TranslateMessage(&message);
              DispatchMessageW(&message);
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
          }
          delayedInitialisationRecovered =
              delayed.status() == effetune::vst::WebViewStatus::ready &&
              FindWindowExW(delayedParent, nullptr, L"EDIT", nullptr) == nullptr;
          delayed.detach(&delayedOwner);
        }
      }
      DestroyWindow(delayedParent);
    }
    webViewProfile.captureChildProcesses();
  }

  // A host that opens the editor from a multi-threaded apartment can never run
  // WebView2, so the editor has to say so natively instead of handing back an
  // empty window that no one can diagnose.
  std::thread apartmentProbe([&] {
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) {
      return;
    }
    const auto probeParent =
        CreateWindowExW(0, className, L"EffeTune WebView MTA Probe",
                        WS_OVERLAPPEDWINDOW, -30000, -30000, 900, 650, nullptr,
                        nullptr, instance, nullptr);
    if (probeParent != nullptr) {
      int probeOwner = 0;
      {
        effetune::vst::WebViewHost probe(
            [](const std::string_view) { return R"({"ok":true})"; },
            std::filesystem::path(EFFETUNE_WEBVIEW_ASSET_DIR), false);
        if (probe.attach(&probeOwner, probeParent,
                         effetune::vst::plugin::kDefaultEditorWidth,
                         effetune::vst::plugin::kDefaultEditorHeight) &&
            probe.status() == effetune::vst::WebViewStatus::unsupportedApartment) {
          std::wstring text(4096, L'\0');
          const auto diagnostic = GetWindow(probeParent, GW_CHILD);
          const auto length =
              diagnostic == nullptr
                  ? 0
                  : GetWindowTextW(diagnostic, text.data(),
                                   static_cast<int>(text.size()));
          text.resize(static_cast<std::size_t>(length));
          multiThreadedApartmentDiagnosed =
              text.find(L"EFFETUNE-UI-MTA") != std::wstring::npos &&
              text.find(L"multi-threaded apartment") != std::wstring::npos &&
              probe.isAttachedTo(&probeOwner);
        }
        probe.shutdown();
        multiThreadedApartmentDiagnosed = !probe.isAttachedTo(&probeOwner) &&
            !probe.attach(&probeOwner, probeParent, 900, 650) &&
            !probe.isAttachedTo(&probeOwner) && multiThreadedApartmentDiagnosed;
        probe.detach(&probeOwner);
      }
      DestroyWindow(probeParent);
    }
    CoUninitialize();
  });
  apartmentProbe.join();

  // Some hosts terminate the component away from the thread that owns the
  // editor. Destruction must marshal the watchdog/diagnostic HWNDs and CHOC
  // WebView back to their creating STA without holding the processor-like lock,
  // with no timer callback left able to enter freed WebViewHost storage.
  std::mutex processorLikeEditorMutex;
  std::shared_ptr<effetune::vst::WebViewHost> offThreadHost;
  std::vector<HWND> offThreadDispatchers;
  std::atomic<bool> offThreadHostPublished{false};
  std::atomic<bool> offThreadHostDestroyed{false};
  std::atomic_bool parentObservedChildDestruction{false};
  ParentWindowContention parentContention{
      &processorLikeEditorMutex, &parentObservedChildDestruction};
  std::thread offThreadUiOwner([&] {
    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
      offThreadHostPublished.store(true, std::memory_order_release);
      return;
    }
    const auto teardownParent = createParent();
    int teardownOwner = 0;
    if (teardownParent != nullptr) {
      SetWindowLongPtrW(teardownParent, GWLP_USERDATA,
                        reinterpret_cast<LONG_PTR>(&parentContention));
    }
    const auto dispatcherWindowsBefore = messageOnlyStaticWindows();
    auto teardownHost = std::make_shared<effetune::vst::WebViewHost>(
        [](const std::string_view) { return R"({"ok":true})"; },
        std::filesystem::path(EFFETUNE_WEBVIEW_ASSET_DIR), false);
    const auto teardownAttached =
        teardownParent != nullptr &&
        teardownHost->attach(&teardownOwner, teardownParent,
                             effetune::vst::plugin::kDefaultEditorWidth,
                             effetune::vst::plugin::kDefaultEditorHeight);
    const auto nativeChild =
        teardownParent == nullptr ? nullptr : GetWindow(teardownParent, GW_CHILD);
    for (const auto dispatcher : messageOnlyStaticWindows()) {
      if (!dispatcherWindowsBefore.contains(dispatcher)) {
        offThreadDispatchers.push_back(dispatcher);
      }
    }
    {
      const std::scoped_lock lock(processorLikeEditorMutex);
      offThreadHost = teardownHost;
    }
    teardownHost.reset();
    offThreadHostPublished.store(true, std::memory_order_release);
    while (!offThreadHostDestroyed.load(std::memory_order_acquire)) {
      MSG message{};
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE) != 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    offThreadUiTeardownCompleted =
        teardownAttached &&
        parentObservedChildDestruction.load(std::memory_order_acquire) &&
        (nativeChild == nullptr || IsWindow(nativeChild) == FALSE) &&
        (teardownParent == nullptr || GetWindow(teardownParent, GW_CHILD) == nullptr);
    if (teardownParent != nullptr) {
      SetWindowLongPtrW(teardownParent, GWLP_USERDATA, 0);
      DestroyWindow(teardownParent);
    }
    CoUninitialize();
  });
  while (!offThreadHostPublished.load(std::memory_order_acquire)) {
    std::this_thread::yield();
  }
  // A recycled HWND can point at a different dispatcher. Its identity must be
  // part of the command, so a stale release cannot destroy that new owner.
  constexpr UINT dispatcherMessage = WM_APP + 0x45f;
  constexpr WPARAM releaseCommand = 1;
  dispatcherIdentityProtected = offThreadDispatchers.size() == 1;
  for (const auto dispatcher : offThreadDispatchers) {
    dispatcherIdentityProtected =
        dispatcherIdentityProtected &&
        SendMessageW(dispatcher, dispatcherMessage, releaseCommand, 0) == 0 &&
        IsWindow(dispatcher) != FALSE;
  }
  std::shared_ptr<effetune::vst::WebViewHost> retiredWebView;
  {
    const std::scoped_lock lock(processorLikeEditorMutex);
    retiredWebView = std::move(offThreadHost);
  }
  retiredWebView.reset();
  offThreadHostDestroyed.store(true, std::memory_order_release);
  offThreadUiOwner.join();

  if (parent != nullptr) {
    DestroyWindow(parent);
  }
  UnregisterClassW(className, instance);

  if (!webViewProfile.cleanup()) {
    std::cerr << "WebView2 child processes did not release the isolated profile: "
              << webViewProfile.path().string() << '\n';
    return 1;
  }

  if (!offThreadUiTeardownCompleted) {
    std::cerr << "Off-thread WebView destruction did not finish on its owning UI thread\n";
    return 1;
  }
  if (!dispatcherIdentityProtected) {
    std::cerr << "A dispatcher accepted a release command with the wrong identity\n";
    return 1;
  }
  if (!attached) {
    std::cerr << "WebView2 could not be attached\n";
    return 1;
  }
  if (smokeState.hostInfoCalls.load(std::memory_order_relaxed) == 0) {
    if (evaluationComplete.load(std::memory_order_acquire)) {
      std::cerr << "WebView evaluation error: " << evaluationError << '\n'
                << "WebView state: " << evaluationResult << '\n'
                << "Readiness diagnostics: " << readinessDiagnostics << '\n';
    }
    std::cerr << "The EffeTune UI did not reach the native bridge\n";
    return 1;
  }
  if (!uiReady.load(std::memory_order_acquire)) {
    std::cerr << "WebView evaluation error: " << evaluationError << '\n'
              << "Registered plug-ins: " << evaluationResult << '\n'
              << "Readiness diagnostics: " << readinessDiagnostics << '\n'
              << "The EffeTune UI did not finish loading its plug-in catalog\n";
    return 1;
  }
  if (!isolatedWebOrigin) {
    std::cerr << "The EffeTune UI reused CHOC's shared default WebView origin\n";
    return 1;
  }
  if (!telemetryDelivered) {
    std::cerr << "A non-empty native telemetry packet did not reach a TelemetryHub subscriber\n";
    return 1;
  }
  if (!spectrumOverlayRendered) {
    std::cerr << "The shared spectrum button did not render native After/Compare PCM and return Off: "
              << spectrumOverlayDiagnostics << '\n';
    return 1;
  }
  if (!amRadioHudDisplayed) {
    std::cerr << "AM Radio Simulator did not receive active DSP state or draw its HUD cards: "
              << amRadioHudDiagnostics << '\n';
    return 1;
  }
  if (!dynamicLatencyServiced) {
    std::cerr << "Dynamic latency servicing was not independently debounced\n";
    return 1;
  }
  if (!nativePerformanceStatusVisible) {
    std::cerr << "Native latency and CPU status did not reach the upstream UI\n";
    return 1;
  }
  if (!historyUsedSingleNativeRestore) {
    std::cerr << "Undo/redo sent more than its single native history-restore request\n";
    return 1;
  }
  if (!updatePluginRoutedByOwnership) {
    std::cerr << "An individual plug-in update ignored its actual A/B ownership\n";
    return 1;
  }
  if (!unsupportedStateWarningShown) {
    std::cerr << "An unavailable inactive-pipeline effect did not show the restore warning\n";
    return 1;
  }
  if (!hiddenContextSynchronized) {
    std::cerr << "A hidden WebView did not rebuild after a native context generation change\n";
    return 1;
  }
  if (!hiddenTelemetryDiscarded) {
    std::cerr << "A hidden telemetry queue was delivered before the resume discard\n";
    return 1;
  }
  if (!contextMenuDisabled) {
    std::cerr << "The browser context menu remains enabled\n";
    return 1;
  }
  if (!homeKeyReservedForHost) {
    std::cerr << "Home remains reachable outside editable VST WebView controls\n";
    return 1;
  }
  if (!spaceKeyRoutingValid) {
    std::cerr << "Space did not retain UI defaults and deliver balanced host key messages\n";
    return 1;
  }
  if (!clipboardReachable) {
    std::cerr << "Normal pipeline clipboard paste is not reachable\n";
    return 1;
  }
  if (!libraryEntriesDisabled) {
    std::cerr << "A music-library startup or keyboard entry remains reachable\n";
    return 1;
  }
  if (!headerControlsAreVstSpecific) {
    std::cerr << "The VST upsampling placement/style, Effects/Visualizer buttons, or hidden "
                 "music/library/documentation header entries are incorrect\n";
    return 1;
  }
  if (!visualizerNavigationWorks) {
    std::cerr << "Visualizer/Effects button navigation did not open the view and then stop "
                 "its sources on return; inspect view initialization and button handlers: "
              << visualizerNavigationDiagnostics << '\n';
    return 1;
  }
  if (!configDialogCategoriesValid) {
    std::cerr << "The VST settings categories, controller mapping entry or preset target were unavailable: "
              << configDialogDiagnostics << '\n';
    return 1;
  }
  if (!languageChangedImmediately) {
    std::cerr << "A language change did not immediately refresh static and dynamic UI\n";
    return 1;
  }
  if (!measurementImportAvailable) {
    std::cerr << "Room EQ did not import, delete, and clear an exported measurement JSON file: "
              << measurementImportDiagnostics << '\n';
    return 1;
  }
  if (!upstream213IntegrationValid) {
    std::cerr << "SFZ browser bank import/preparation/deletion or Guitar Visualizer integration failed: "
              << upstream213IntegrationDiagnostics << '\n';
    return 1;
  }
  if (!irReverbReady || !reopenedIrReverbReady) {
    std::cerr << "IR Reverb did not show its ready status and impulse response: "
              << irReverbDiagnostics << '\n';
    return 1;
  }
  if (!lateEvaluationIsolated) {
    std::cerr << "A late WebView evaluation interfered with a subsequent result\n";
    return 1;
  }
  if (!aboutNoticesReachable) {
    std::cerr << "The About dialog did not show the Mixwright version and complete third-party "
                 "notices\n";
    return 1;
  }
  if (!externalLinksRouted) {
    std::cerr << "A Help, GitHub, or AI action did not route its production URL to the native host "
                 "(app-help="
              << smokeState.externalAppHelpCalls.load(std::memory_order_relaxed) << ", github="
              << smokeState.externalGitHubCalls.load(std::memory_order_relaxed) << ", help="
              << smokeState.externalHelpCalls.load(std::memory_order_relaxed) << ", ai="
              << smokeState.externalAiCalls.load(std::memory_order_relaxed) << ", remapped="
              << smokeState.remappedExternalHelpCalls.load(std::memory_order_relaxed)
              << ", invalid="
              << smokeState.invalidExternalDocumentationCalls.load(std::memory_order_relaxed)
              << ")\n";
    return 1;
  }
  if (!masterToggleReachedNative) {
    std::cerr << "The UI master toggle did not call the native master-bypass route\n";
    return 1;
  }
  if (!defaultViewportFits) {
    std::cerr << "The default one-column editor viewport has horizontal overflow\n";
    return 1;
  }
  if (!editorOwnershipRespected) {
    std::cerr << "WebView ownership changed after a failed attach or stale editor removal\n";
    return 1;
  }
  if (!reattachedWithFreshWebView) {
    std::cerr << "A replacement parent did not receive a freshly-created WebView\n";
    return 1;
  }
  if (!recoveredAfterParentDestruction) {
    std::cerr << "A WebView with a destroyed parent was not recreated on reattachment\n";
    return 1;
  }
  if (!reopenedReadyEditorWasRebuilt) {
    std::cerr << "Reopening the editor reused a WebView whose controller belonged to the "
                 "previous parent instead of rebuilding it\n";
    return 1;
  }
  if (!missingResourceFixtureReady) {
    std::cerr << "The startup.js-missing WebView fixture was not verified\n";
    return 1;
  }
  if (!missingResourceFixtureCleanupSucceeded) {
    std::cerr << "The startup.js-missing WebView fixture was not cleaned up\n";
    return 1;
  }
  if (!missingResourceGuidanceShown) {
    std::cerr << "Missing WebView assets did not show actionable reinstall guidance\n";
    return 1;
  }
  if (!editorReportedReady) {
    std::cerr << "A working editor did not report a ready WebView status\n";
    return 1;
  }
  if (!multiThreadedApartmentDiagnosed) {
    std::cerr << "An editor opened from a multi-threaded apartment showed no native "
                 "diagnostics\n";
    return 1;
  }
  if (!initialisationTimeoutDiagnosed) {
    std::cerr << "A WebView2 construction that never completed left an unexplained "
                 "empty editor\n";
    return 1;
  }
  if (!runtimeFailureDiagnosed) {
    std::cerr << "A WebView2 creation failure did not show runtime repair guidance\n";
    return 1;
  }
  if (!delayedInitialisationRecovered) {
    std::cerr << "A pending WebView2 creation did not recover after dispatch resumed\n";
    return 1;
  }
  if (smokeState.prematureEmptyRebuildCalls.load(std::memory_order_relaxed) != 0) {
    std::cerr << "A recreated WebView cleared the native pipeline before restoring its state\n";
    return 1;
  }
  std::cout << "EffeTune WebView exercised AM Radio HUD state, telemetry resume, history "
            "restore, A/B routing, "
               "unavailable-state warning, host Home/Space shortcuts, clipboard, excluded library, "
               "context, language, "
               "Room EQ measurement import, About notices, external links, bypass, and editor "
               "reattachment\n";
  return 0;
}
