#include "native_file_dialog.h"

#include <algorithm>
#include <cctype>
#include <cstring>
#include <fstream>
#include <iterator>

#if defined(_WIN32)
#include <Windows.h>
#include <ShObjIdl.h>
#elif defined(__APPLE__)
#include <objc/message.h>
#include <objc/runtime.h>
#endif

namespace effetune::vst::plugin {
namespace {

constexpr std::uintmax_t kMaximumPresetBytes = 8u * 1024u * 1024u;

struct DialogFileType {
  std::string_view extension;
  const wchar_t *label;
  const wchar_t *pattern;
};

constexpr DialogFileType kPresetFileType{
    ".effetune_preset", L"EffeTune Mixwright preset", L"*.effetune_preset"};
constexpr DialogFileType kBackupFileType{
    ".effetune_backup", L"EffeTune Mixwright backup", L"*.effetune_backup"};
constexpr DialogFileType kDiagnosticsFileType{".txt", L"Text document", L"*.txt"};

void setError(std::string *destination, std::string message) {
  if (destination != nullptr) {
    *destination = std::move(message);
  }
}

bool hasExchangeExtension(const std::filesystem::path &path,
                          const std::string_view expected = ".effetune_preset") {
  auto extension = presetPathToUtf8(path.extension());
  std::transform(extension.begin(), extension.end(), extension.begin(),
                 [](const unsigned char value) { return static_cast<char>(std::tolower(value)); });
  return extension == expected;
}

#if defined(_WIN32)
class ComScope {
public:
  ComScope() : result_(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED)) {}
  ~ComScope() {
    if (result_ == S_OK || result_ == S_FALSE) {
      CoUninitialize();
    }
  }

private:
  HRESULT result_ = E_FAIL;
};

template <typename Dialog>
std::optional<std::filesystem::path> runWindowsDialog(const CLSID &classId,
                                                      const std::wstring &defaultName,
                                                      const DialogFileType *fileType = &kPresetFileType,
                                                      std::string *error = nullptr) {
  ComScope com;
  Dialog *dialog = nullptr;
  if (FAILED(CoCreateInstance(classId, nullptr, CLSCTX_INPROC_SERVER,
                              __uuidof(Dialog), reinterpret_cast<void **>(&dialog)))) {
    return std::nullopt;
  }
  if (fileType == nullptr) {
    FILEOPENDIALOGOPTIONS options{};
    (void)dialog->GetOptions(&options);
    (void)dialog->SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
  } else {
    const COMDLG_FILTERSPEC filter[] = {
        {fileType->label, fileType->pattern}, {L"All files", L"*.*"}};
    (void)dialog->SetFileTypes(fileType == &kDiagnosticsFileType ? 1u : 2u, filter);
    (void)dialog->SetFileTypeIndex(1);
    (void)dialog->SetDefaultExtension(fileType->pattern + 2);
  }
  if (!defaultName.empty()) {
    (void)dialog->SetFileName(defaultName.c_str());
  }
  const auto shown = dialog->Show(nullptr);
  if (shown != S_OK) {
    dialog->Release();
    if (error != nullptr && shown == HRESULT_FROM_WIN32(ERROR_CANCELLED)) error->clear();
    return std::nullopt;
  }
  IShellItem *item = nullptr;
  if (FAILED(dialog->GetResult(&item)) || item == nullptr) {
    dialog->Release();
    return std::nullopt;
  }
  PWSTR value = nullptr;
  const auto result = item->GetDisplayName(SIGDN_FILESYSPATH, &value);
  std::optional<std::filesystem::path> path;
  if (SUCCEEDED(result) && value != nullptr) {
    path = std::filesystem::path(value);
  }
  CoTaskMemFree(value);
  item->Release();
  dialog->Release();
  if (fileType != nullptr && path.has_value() && !hasExchangeExtension(*path, fileType->extension)) {
    setError(error, "The selected filename has an unsupported extension. Choose a different name.");
    return std::nullopt;
  }
  if (error != nullptr && path.has_value()) error->clear();
  return path;
}

std::wstring utf8ToWide(const std::string_view value) {
  if (value.empty()) return {};
  const auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                                        static_cast<int>(value.size()), nullptr, 0);
  if (size <= 0) return {};
  std::wstring result(static_cast<std::size_t>(size), L'\0');
  (void)MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                            static_cast<int>(value.size()), result.data(), size);
  return result;
}
#elif defined(__APPLE__)
std::optional<std::filesystem::path> runMacDialog(const bool save,
                                                  const std::string_view defaultName,
                                                  const DialogFileType *fileType = &kPresetFileType,
                                                  std::string *error = nullptr) {
  using SendId = id (*)(id, SEL);
  using SendIdCString = id (*)(id, SEL, const char *);
  using SendIdId = id (*)(id, SEL, id);
  using SendVoidId = void (*)(id, SEL, id);
  using SendInteger = long (*)(id, SEL);
  using SendCString = const char *(*)(id, SEL);

  const auto panelClass = reinterpret_cast<id>(
      objc_getClass(save ? "NSSavePanel" : "NSOpenPanel"));
  auto panel = reinterpret_cast<SendId>(objc_msgSend)(
      panelClass, sel_registerName(save ? "savePanel" : "openPanel"));
  if (panel == nullptr) return std::nullopt;
  if (!save) {
    const auto folder = fileType == nullptr;
    using SendVoidBool = void (*)(id, SEL, bool);
    reinterpret_cast<SendVoidBool>(objc_msgSend)(panel, sel_registerName("setCanChooseDirectories:"), folder);
    reinterpret_cast<SendVoidBool>(objc_msgSend)(panel, sel_registerName("setCanChooseFiles:"), !folder);
    reinterpret_cast<SendVoidBool>(objc_msgSend)(panel, sel_registerName("setAllowsMultipleSelection:"), false);
  }
  if (save && !defaultName.empty()) {
    const auto stringClass = reinterpret_cast<id>(objc_getClass("NSString"));
    const auto name = reinterpret_cast<SendIdCString>(objc_msgSend)(
        stringClass, sel_registerName("stringWithUTF8String:"),
        std::string(defaultName).c_str());
    reinterpret_cast<SendVoidId>(objc_msgSend)(
        panel, sel_registerName("setNameFieldStringValue:"), name);
    if (fileType == &kDiagnosticsFileType) {
      const auto extension = reinterpret_cast<SendIdCString>(objc_msgSend)(
          stringClass, sel_registerName("stringWithUTF8String:"), fileType->extension.data() + 1);
      const auto types = reinterpret_cast<SendIdId>(objc_msgSend)(
          reinterpret_cast<id>(objc_getClass("NSArray")), sel_registerName("arrayWithObject:"), extension);
      reinterpret_cast<SendVoidId>(objc_msgSend)(panel, sel_registerName("setAllowedFileTypes:"), types);
    }
  }
  const auto response = reinterpret_cast<SendInteger>(objc_msgSend)(panel, sel_registerName("runModal"));
  if (response != 1) {
    if (error != nullptr && response == 0) error->clear();
    return std::nullopt;
  }
  const auto url = reinterpret_cast<SendId>(objc_msgSend)(panel, sel_registerName("URL"));
  const auto pathString = reinterpret_cast<SendId>(objc_msgSend)(url, sel_registerName("path"));
  const auto utf8 = reinterpret_cast<SendCString>(objc_msgSend)(
      pathString, sel_registerName("UTF8String"));
  if (utf8 == nullptr) return std::nullopt;
  auto path = presetPathFromUtf8(utf8);
  if (fileType != nullptr && !hasExchangeExtension(path, fileType->extension)) {
    setError(error, "The selected filename has an unsupported extension. Choose a different name.");
    return std::nullopt;
  }
  if (error != nullptr) error->clear();
  return path;
}
#endif

} // namespace

std::optional<std::filesystem::path> chooseSfzFolder() {
#if defined(_WIN32)
  return runWindowsDialog<IFileOpenDialog>(CLSID_FileOpenDialog, {}, nullptr);
#elif defined(__APPLE__)
  return runMacDialog(false, {}, nullptr);
#else
  return std::nullopt;
#endif
}

std::vector<std::filesystem::path> chooseSfzFiles() {
  std::vector<std::filesystem::path> paths;
  constexpr std::size_t maximumFiles = 10000;
#if defined(_WIN32)
  ComScope com;
  IFileOpenDialog *dialog = nullptr;
  if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                               IID_PPV_ARGS(&dialog)))) return paths;
  FILEOPENDIALOGOPTIONS options{};
  (void)dialog->GetOptions(&options);
  (void)dialog->SetOptions(options | FOS_ALLOWMULTISELECT | FOS_FORCEFILESYSTEM |
                         FOS_FILEMUSTEXIST | FOS_PATHMUSTEXIST);
  const COMDLG_FILTERSPEC filter[]{ {L"SoundFont and SFZ instruments", L"*.sf2;*.sf3;*.sfz"} };
  (void)dialog->SetFileTypes(1, filter);
  IShellItemArray *items = nullptr;
  if (dialog->Show(nullptr) == S_OK && SUCCEEDED(dialog->GetResults(&items))) {
    DWORD count = 0;
    if (SUCCEEDED(items->GetCount(&count)) && count <= maximumFiles) {
      for (DWORD index = 0; index < count; ++index) {
        IShellItem *item = nullptr;
        PWSTR value = nullptr;
        if (SUCCEEDED(items->GetItemAt(index, &item))) {
          if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &value)) && value)
            paths.emplace_back(value);
          CoTaskMemFree(value);
          item->Release();
        }
      }
    }
    items->Release();
  }
  dialog->Release();
#elif defined(__APPLE__)
  using SendId = id (*)(id, SEL);
  using SendBool = void (*)(id, SEL, bool);
  using SendInteger = unsigned long (*)(id, SEL);
  using SendIndex = id (*)(id, SEL, unsigned long);
  using SendCString = const char *(*)(id, SEL);
  const auto panel = reinterpret_cast<SendId>(objc_msgSend)(
      reinterpret_cast<id>(objc_getClass("NSOpenPanel")), sel_registerName("openPanel"));
  if (!panel) return paths;
  reinterpret_cast<SendBool>(objc_msgSend)(panel, sel_registerName("setCanChooseDirectories:"), false);
  reinterpret_cast<SendBool>(objc_msgSend)(panel, sel_registerName("setCanChooseFiles:"), true);
  reinterpret_cast<SendBool>(objc_msgSend)(panel, sel_registerName("setAllowsMultipleSelection:"), true);
  if (reinterpret_cast<SendInteger>(objc_msgSend)(panel, sel_registerName("runModal")) != 1) return paths;
  const auto urls = reinterpret_cast<SendId>(objc_msgSend)(panel, sel_registerName("URLs"));
  const auto count = reinterpret_cast<SendInteger>(objc_msgSend)(urls, sel_registerName("count"));
  if (count > maximumFiles) return paths;
  for (unsigned long index = 0; index < count; ++index) {
    const auto url = reinterpret_cast<SendIndex>(objc_msgSend)(urls, sel_registerName("objectAtIndex:"), index);
    const auto path = reinterpret_cast<SendId>(objc_msgSend)(url, sel_registerName("path"));
    const auto value = reinterpret_cast<SendCString>(objc_msgSend)(path, sel_registerName("UTF8String"));
    if (value) paths.push_back(presetPathFromUtf8(value));
  }
#endif
  if (std::any_of(paths.begin(), paths.end(), [](const auto &path) {
        return !hasExchangeExtension(path, ".sfz") && !hasExchangeExtension(path, ".sf2") &&
               !hasExchangeExtension(path, ".sf3");
      })) paths.clear();
  return paths;
}

std::optional<std::filesystem::path> choosePresetToOpen() {
#if defined(_WIN32)
  return runWindowsDialog<IFileOpenDialog>(CLSID_FileOpenDialog, {});
#elif defined(__APPLE__)
  return runMacDialog(false, {});
#else
  return std::nullopt;
#endif
}

std::optional<std::filesystem::path> choosePresetToSave(const std::string_view defaultName) {
  auto name = std::string(defaultName);
  if (!name.ends_with(".effetune_preset")) {
    name += ".effetune_preset";
  }
#if defined(_WIN32)
  return runWindowsDialog<IFileSaveDialog>(CLSID_FileSaveDialog, utf8ToWide(name));
#elif defined(__APPLE__)
  return runMacDialog(true, name);
#else
  return std::nullopt;
#endif
}

std::optional<std::filesystem::path> chooseBackupToSave(const std::string_view defaultName) {
  auto name = std::filesystem::path(defaultName).filename().string();
  if (!name.ends_with(".effetune_backup")) name += ".effetune_backup";
#if defined(_WIN32)
  return runWindowsDialog<IFileSaveDialog>(CLSID_FileSaveDialog, utf8ToWide(name), &kBackupFileType);
#elif defined(__APPLE__)
  return runMacDialog(true, name, &kBackupFileType);
#else
  return std::nullopt;
#endif
}

std::optional<std::filesystem::path> chooseDiagnosticsToSave(std::string *error) {
  setError(error, "Unable to open the save dialog. Try again.");
#if defined(_WIN32)
  return runWindowsDialog<IFileSaveDialog>(CLSID_FileSaveDialog,
      L"effetune-mixwright-diagnostics.txt", &kDiagnosticsFileType, error);
#elif defined(__APPLE__)
  return runMacDialog(true, "effetune-mixwright-diagnostics.txt", &kDiagnosticsFileType, error);
#else
  return std::nullopt;
#endif
}

std::string presetPathToUtf8(const std::filesystem::path &path) {
  const auto value = path.u8string();
  return {reinterpret_cast<const char *>(value.data()), value.size()};
}

std::filesystem::path presetPathFromUtf8(const std::string_view path) {
  std::u8string value(path.size(), u8'\0');
  std::memcpy(value.data(), path.data(), path.size());
  return std::filesystem::path(value);
}

bool readPresetExchangeFile(const std::filesystem::path &path, std::string &content,
                            std::string *error) {
  std::error_code statusError;
  if (!hasExchangeExtension(path) || !std::filesystem::is_regular_file(path, statusError)) {
    setError(error, "The selected preset file does not exist");
    return false;
  }
  const auto bytes = std::filesystem::file_size(path, statusError);
  if (statusError || bytes > kMaximumPresetBytes) {
    setError(error, "The selected preset file exceeds the 8 MB limit");
    return false;
  }
  std::ifstream input(path, std::ios::binary);
  if (!input) {
    setError(error, "Unable to open the selected preset file");
    return false;
  }
  content.assign(std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>());
  return input.good() || input.eof();
}

bool writePresetExchangeFile(const std::filesystem::path &path, const std::string_view content,
                             std::string *error) {
  if (!hasExchangeExtension(path) || content.size() > kMaximumPresetBytes) {
    setError(error, "Preset export must use .effetune_preset and be at most 8 MB");
    return false;
  }
  std::ofstream output(path, std::ios::binary | std::ios::trunc);
  if (!output) {
    setError(error, "Unable to create the selected preset file");
    return false;
  }
  output.write(content.data(), static_cast<std::streamsize>(content.size()));
  if (!output) {
    setError(error, "Unable to write the selected preset file");
    return false;
  }
  return true;
}

} // namespace effetune::vst::plugin
