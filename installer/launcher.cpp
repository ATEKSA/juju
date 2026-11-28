#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <shellapi.h>
#include <string>
#include <iostream>

static bool isPortOpen(unsigned short port) {
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET) return false;

  u_long nonBlocking = 1;
  ioctlsocket(s, FIONBIO, &nonBlocking);

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port);
  inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);

  connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));

  fd_set writeSet;
  FD_ZERO(&writeSet);
  FD_SET(s, &writeSet);
  timeval tv{0, 200000}; // 200ms
  int res = select(0, nullptr, &writeSet, nullptr, &tv);
  int err = 0;
  int len = sizeof(err);
  if (res > 0) {
    getsockopt(s, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&err), &len);
  }
  closesocket(s);
  return res > 0 && err == 0;
}

static std::wstring getExeDir() {
  wchar_t buf[MAX_PATH * 2];
  DWORD len = GetModuleFileNameW(nullptr, buf, MAX_PATH * 2);
  std::wstring full(buf, len);
  size_t pos = full.find_last_of(L"\\/");
  return pos == std::wstring::npos ? L"." : full.substr(0, pos);
}

int wmain() {
  SetConsoleOutputCP(CP_UTF8);
  SetConsoleTitleW(L"SiMplE — Local MoE AI Studio (http://127.0.0.1:11435)");

  WSADATA wsa{};
  WSAStartup(MAKEWORD(2, 2), &wsa);

  const unsigned short port = 11435;
  const std::wstring url = L"http://127.0.0.1:11435";

  // If SiMplE is already running, just open the browser tab
  if (isPortOpen(port)) {
    ShellExecuteW(nullptr, L"open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    WSACleanup();
    return 0;
  }

  std::wstring dir = getExeDir();
  std::wstring nodeExe = dir + L"\\runtime\\node.exe";
  std::wstring serverEntry = dir + L"\\app\\simple-server.mjs";
  std::wstring webDir = dir + L"\\app\\web";

  if (GetFileAttributesW(nodeExe.c_str()) == INVALID_FILE_ATTRIBUTES) {
    MessageBoxW(
      nullptr,
      L"Не найден файл runtime\\node.exe. Переустановите SiMplE Studio через SiMplE-Setup.exe.",
      L"SiMplE Studio",
      MB_OK | MB_ICONERROR
    );
    WSACleanup();
    return 1;
  }

  SetEnvironmentVariableW(L"SIMPLE_DATA_DIR", dir.c_str());
  SetEnvironmentVariableW(L"SIMPLE_WEB_DIR", webDir.c_str());
  SetEnvironmentVariableW(L"SIMPLE_PORT", L"11435");
  SetEnvironmentVariableW(L"SIMPLE_HOST", L"127.0.0.1");

  // Bind child process lifetime to this launcher window via a Win32 Job Object
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
    jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
  }

  std::wstring cmdLine = L"\"" + nodeExe + L"\" \"" + serverEntry + L"\"";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};

  std::wcout << L"=======================================================\n";
  std::wcout << L"  SiMplE — Local MoE AI Studio\n";
  std::wcout << L"  Studio & API: http://127.0.0.1:11435\n";
  std::wcout << L"  Не закрывайте это окно во время работы с локальным ИИ.\n";
  std::wcout << L"=======================================================\n\n";

  BOOL ok = CreateProcessW(
    nodeExe.c_str(),
    cmdLine.data(),
    nullptr,
    nullptr,
    TRUE,
    0,
    nullptr,
    dir.c_str(),
    &si,
    &pi
  );

  if (!ok) {
    MessageBoxW(
      nullptr,
      L"Не удалось запустить сервер SiMplE Studio.",
      L"SiMplE Studio",
      MB_OK | MB_ICONERROR
    );
    WSACleanup();
    return 1;
  }

  if (job) {
    AssignProcessToJobObject(job, pi.hProcess);
  }

  // Wait up to 12 seconds for server startup, then open browser automatically
  for (int i = 0; i < 40; ++i) {
    if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0) break;
    if (isPortOpen(port)) {
      ShellExecuteW(nullptr, L"open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
      break;
    }
    Sleep(250);
  }

  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exitCode = 0;
  GetExitCodeProcess(pi.hProcess, &exitCode);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  if (job) CloseHandle(job);
  WSACleanup();
  return static_cast<int>(exitCode);
}
