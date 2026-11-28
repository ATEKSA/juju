#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>
#include <commctrl.h>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

static const char SFX_MAGIC[8] = {'S', 'M', 'P', 'L', 'S', 'F', 'X', '1'};

static HWND g_wnd = nullptr;
static HWND g_label = nullptr;
static HWND g_progress = nullptr;
static std::wstring g_installDir;
static std::wstring g_errorMsg;
static bool g_success = false;

static void setStatus(const wchar_t* text, int pct) {
  if (g_label) SetWindowTextW(g_label, text);
  if (g_progress) SendMessageW(g_progress, PBM_SETPOS, pct, 0);
}

static bool createShortcut(
  const std::wstring& lnkPath,
  const std::wstring& targetPath,
  const std::wstring& workDir,
  const std::wstring& desc
) {
  IShellLinkW* psl = nullptr;
  HRESULT hr = CoCreateInstance(
    CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, reinterpret_cast<void**>(&psl)
  );
  if (FAILED(hr) || !psl) return false;

  psl->SetPath(targetPath.c_str());
  psl->SetWorkingDirectory(workDir.c_str());
  psl->SetDescription(desc.c_str());
  psl->SetIconLocation(targetPath.c_str(), 0);

  IPersistFile* ppf = nullptr;
  hr = psl->QueryInterface(IID_IPersistFile, reinterpret_cast<void**>(&ppf));
  bool ok = false;
  if (SUCCEEDED(hr) && ppf) {
    hr = ppf->Save(lnkPath.c_str(), TRUE);
    ok = SUCCEEDED(hr);
    ppf->Release();
  }
  psl->Release();
  return ok;
}

static bool runHidden(const std::wstring& cmdLine, DWORD& exitCode) {
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION pi{};
  std::wstring mutableCmd = cmdLine;
  if (!CreateProcessW(nullptr, mutableCmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
    return false;
  }
  WaitForSingleObject(pi.hProcess, 180000);
  GetExitCodeProcess(pi.hProcess, &exitCode);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return true;
}

static std::wstring getKnownFolder(REFKNOWNFOLDERID id) {
  PWSTR raw = nullptr;
  if (SUCCEEDED(SHGetKnownFolderPath(id, 0, nullptr, &raw)) && raw) {
    std::wstring res(raw);
    CoTaskMemFree(raw);
    return res;
  }
  return L"";
}

static DWORD WINAPI installThread(LPVOID) {
  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

  try {
    setStatus(L"Читаю встроенный архив SiMplE Studio...", 10);

    wchar_t selfPathBuf[MAX_PATH * 2];
    DWORD len = GetModuleFileNameW(nullptr, selfPathBuf, MAX_PATH * 2);
    std::wstring selfPath(selfPathBuf, len);

    HANDLE hSelf = CreateFileW(selfPath.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hSelf == INVALID_HANDLE_VALUE) {
      throw std::wstring(L"Не удалось открыть файл установщика.");
    }

    LARGE_INTEGER fileSize{};
    GetFileSizeEx(hSelf, &fileSize);
    if (fileSize.QuadPart < 32) {
      CloseHandle(hSelf);
      throw std::wstring(L"Файл установщика повреждён (слишком малый размер).");
    }

    LARGE_INTEGER footerPos{};
    footerPos.QuadPart = fileSize.QuadPart - 16;
    SetFilePointerEx(hSelf, footerPos, nullptr, FILE_BEGIN);

    uint64_t payloadSize = 0;
    char magic[8] = {};
    DWORD bytesRead = 0;
    ReadFile(hSelf, &payloadSize, 8, &bytesRead, nullptr);
    ReadFile(hSelf, magic, 8, &bytesRead, nullptr);

    if (std::memcmp(magic, SFX_MAGIC, 8) != 0 || payloadSize == 0 ||
        static_cast<int64_t>(payloadSize) > fileSize.QuadPart - 16) {
      CloseHandle(hSelf);
      throw std::wstring(L"Встроенный пакет установки не найден или повреждён.");
    }

    wchar_t tempDirBuf[MAX_PATH];
    GetTempPathW(MAX_PATH, tempDirBuf);
    std::wstring tempZip = std::wstring(tempDirBuf) + L"SiMplE-payload.zip";

    HANDLE hZip = CreateFileW(tempZip.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hZip == INVALID_HANDLE_VALUE) {
      CloseHandle(hSelf);
      throw std::wstring(L"Не удалось создать временный архив в %TEMP%.");
    }

    LARGE_INTEGER payloadStart{};
    payloadStart.QuadPart = fileSize.QuadPart - 16 - static_cast<int64_t>(payloadSize);
    SetFilePointerEx(hSelf, payloadStart, nullptr, FILE_BEGIN);

    setStatus(L"Извлекаю пакет приложения...", 25);
    std::vector<char> chunk(1024 * 1024);
    uint64_t remaining = payloadSize;
    uint64_t copied = 0;
    while (remaining > 0) {
      DWORD toRead = static_cast<DWORD>(remaining > chunk.size() ? chunk.size() : remaining);
      DWORD r = 0, w = 0;
      if (!ReadFile(hSelf, chunk.data(), toRead, &r, nullptr) || r == 0) break;
      WriteFile(hZip, chunk.data(), r, &w, nullptr);
      remaining -= r;
      copied += r;
      int pct = 25 + static_cast<int>((copied * 35) / payloadSize);
      setStatus(L"Извлекаю пакет приложения...", pct);
    }
    CloseHandle(hZip);
    CloseHandle(hSelf);

    setStatus(L"Создаю папку установки и распаковываю файлы...", 65);
    SHCreateDirectoryExW(nullptr, g_installDir.c_str(), nullptr);

    // Use Windows built-in tar.exe (fast, native zip extraction on Win10/11)
    wchar_t sysDir[MAX_PATH];
    GetSystemDirectoryW(sysDir, MAX_PATH);
    std::wstring tarExe = std::wstring(sysDir) + L"\\tar.exe";
    std::wstring extractCmd = L"\"" + tarExe + L"\" -xf \"" + tempZip + L"\" -C \"" + g_installDir + L"\"";

    DWORD exitCode = 1;
    bool extracted = runHidden(extractCmd, exitCode) && exitCode == 0;
    if (!extracted) {
      // Fallback to PowerShell Expand-Archive
      std::wstring psCmd =
        L"powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"Expand-Archive -Path '" +
        tempZip + L"' -DestinationPath '" + g_installDir + L"' -Force\"";
      extracted = runHidden(psCmd, exitCode) && exitCode == 0;
    }

    DeleteFileW(tempZip.c_str());
    if (!extracted) {
      throw std::wstring(L"Не удалось распаковать файлы в " + g_installDir);
    }

    setStatus(L"Создаю ярлыки на Рабочем столе и в меню Пуск...", 88);
    std::wstring launcherExe = g_installDir + L"\\SiMplE.exe";
    std::wstring desktopDir = getKnownFolder(FOLDERID_Desktop);
    std::wstring programsDir = getKnownFolder(FOLDERID_Programs);

    if (!desktopDir.empty()) {
      createShortcut(
        desktopDir + L"\\SiMplE Studio.lnk",
        launcherExe,
        g_installDir,
        L"SiMplE — Локальный MoE ИИ-оркестратор и Studio"
      );
    }
    if (!programsDir.empty()) {
      createShortcut(
        programsDir + L"\\SiMplE Studio.lnk",
        launcherExe,
        g_installDir,
        L"SiMplE — Локальный MoE ИИ-оркестратор и Studio"
      );
    }

    // Write clean uninstaller script
    std::wstring uninstPath = g_installDir + L"\\Uninstall-SiMplE.bat";
    HANDLE hBat = CreateFileW(uninstPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hBat != INVALID_HANDLE_VALUE) {
      const char* bat =
        "@echo off\r\n"
        "chcp 65001 >nul\r\n"
        "echo Удаление SiMplE Studio...\r\n"
        "taskkill /F /IM SiMplE.exe >nul 2>&1\r\n"
        "del /F /Q \"%USERPROFILE%\\Desktop\\SiMplE Studio.lnk\" >nul 2>&1\r\n"
        "del /F /Q \"%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\SiMplE Studio.lnk\" >nul 2>&1\r\n"
        "echo Ярлыки удалены. Для полного удаления закройте это окно и удалите папку %LOCALAPPDATA%\\SiMplE\r\n"
        "pause\r\n";
      DWORD written = 0;
      WriteFile(hBat, bat, static_cast<DWORD>(std::strlen(bat)), &written, nullptr);
      CloseHandle(hBat);
    }

    setStatus(L"Установка завершена!", 100);
    g_success = true;
  } catch (const std::wstring& err) {
    g_errorMsg = err;
    g_success = false;
  }

  CoUninitialize();
  PostMessageW(g_wnd, WM_APP + 1, 0, 0);
  return 0;
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_APP + 1:
      DestroyWindow(hwnd);
      return 0;
    case WM_DESTROY:
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(hwnd, msg, wp, lp);
  }
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, LPWSTR, int) {
  INITCOMMONCONTROLSEX icc{sizeof(icc), ICC_PROGRESS_CLASS};
  InitCommonControlsEx(&icc);

  std::wstring localAppData = getKnownFolder(FOLDERID_LocalAppData);
  if (localAppData.empty()) {
    wchar_t buf[MAX_PATH];
    GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH);
    localAppData = buf;
  }
  g_installDir = localAppData + L"\\SiMplE";

  std::wstring prompt =
    L"Установить SiMplE Studio (локальный MoE ИИ-оркестратор)?\n\n"
    L"Папка установки:\n" + g_installDir + L"\n\n"
    L"• Автономный запуск (Node.js уже встроен, ничего доставлять не нужно)\n"
    L"• Ярлыки на Рабочем столе и в меню Пуск\n"
    L"• Скачивание llama-server и GGUF-моделей прямо из Studio\n\n"
    L"Начать установку?";

  int choice = MessageBoxW(
    nullptr,
    prompt.c_str(),
    L"Установка SiMplE Studio",
    MB_YESNO | MB_ICONINFORMATION
  );
  if (choice != IDYES) return 0;

  WNDCLASSW wc{};
  wc.lpfnWndProc = WndProc;
  wc.hInstance = hInst;
  wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
  wc.lpszClassName = L"SiMplESetupWnd";
  wc.hIcon = LoadIconW(hInst, MAKEINTRESOURCEW(101));
  RegisterClassW(&wc);

  int winW = 460;
  int winH = 150;
  int sx = (GetSystemMetrics(SM_CXSCREEN) - winW) / 2;
  int sy = (GetSystemMetrics(SM_CYSCREEN) - winH) / 2;

  g_wnd = CreateWindowExW(
    WS_EX_DLGMODALFRAME,
    wc.lpszClassName,
    L"Установка SiMplE Studio",
    WS_OVERLAPPED | WS_CAPTION | WS_VISIBLE,
    sx, sy, winW, winH,
    nullptr, nullptr, hInst, nullptr
  );

  HFONT font = CreateFontW(
    16, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
    DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
    CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI"
  );

  g_label = CreateWindowExW(
    0, L"STATIC", L"Подготовка к установке...",
    WS_CHILD | WS_VISIBLE,
    20, 22, 405, 24,
    g_wnd, nullptr, hInst, nullptr
  );
  SendMessageW(g_label, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);

  g_progress = CreateWindowExW(
    0, PROGRESS_CLASSW, nullptr,
    WS_CHILD | WS_VISIBLE | PBS_SMOOTH,
    20, 58, 405, 22,
    g_wnd, nullptr, hInst, nullptr
  );
  SendMessageW(g_progress, PBM_SETRANGE, 0, MAKELPARAM(0, 100));

  HANDLE hThread = CreateThread(nullptr, 0, installThread, nullptr, 0, nullptr);

  MSG m{};
  while (GetMessageW(&m, nullptr, 0, 0)) {
    TranslateMessage(&m);
    DispatchMessageW(&m);
  }
  if (hThread) {
    WaitForSingleObject(hThread, 5000);
    CloseHandle(hThread);
  }
  DeleteObject(font);

  if (!g_success) {
    MessageBoxW(
      nullptr,
      (L"Ошибка установки:\n\n" + g_errorMsg).c_str(),
      L"Установка SiMplE Studio",
      MB_OK | MB_ICONERROR
    );
    return 1;
  }

  int launchChoice = MessageBoxW(
    nullptr,
    L"SiMplE Studio успешно установлен!\n\nЯрлык «SiMplE Studio» создан на Рабочем столе.\nЗапустить SiMplE Studio сейчас?",
    L"Установка завершена",
    MB_YESNO | MB_ICONINFORMATION
  );

  if (launchChoice == IDYES) {
    std::wstring launcherExe = g_installDir + L"\\SiMplE.exe";
    ShellExecuteW(nullptr, L"open", launcherExe.c_str(), nullptr, g_installDir.c_str(), SW_SHOWNORMAL);
  }

  return 0;
}
