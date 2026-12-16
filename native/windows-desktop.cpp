// Opt-in inactive Win32 desktop probe. No SwitchDesktop, SendInput or desktop-DC capture.
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <ole2.h>
#include <sddl.h>
#include <uiautomation.h>

#include <cstdio>
#include <stdexcept>
#include <string>
#include <vector>

static void check(bool ok, const char *operation) {
    if (!ok) throw std::runtime_error(std::string(operation) + ": " + std::to_string(GetLastError()));
}

struct Handle {
    HANDLE value = nullptr;
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
    Handle() = default;
    Handle(const Handle &) = delete;
    Handle &operator=(const Handle &) = delete;
};

struct PrivateSecurity {
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, FALSE};
    PrivateSecurity() {
        Handle token;
        check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value), "OpenProcessToken");
        DWORD size = 0;
        GetTokenInformation(token.value, TokenUser, nullptr, 0, &size);
        check(size > 0, "TokenUser size");
        std::vector<BYTE> data(size);
        check(GetTokenInformation(token.value, TokenUser, data.data(), size, &size), "TokenUser");
        auto user = reinterpret_cast<TOKEN_USER *>(data.data());
        PWSTR sid = nullptr;
        check(ConvertSidToStringSidW(user->User.Sid, &sid), "ConvertSidToStringSidW");
        auto acl = std::wstring(L"D:P(A;;GA;;;") + sid + L")";
        LocalFree(sid);
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(acl.c_str(), SDDL_REVISION_1,
            &attributes.lpSecurityDescriptor, nullptr), "Security descriptor");
    }
    ~PrivateSecurity() { LocalFree(attributes.lpSecurityDescriptor); }
};

static std::wstring uniqueName() {
    GUID guid;
    check(SUCCEEDED(CoCreateGuid(&guid)), "CoCreateGuid");
    wchar_t text[40];
    check(StringFromGUID2(guid, text, 40) > 0, "StringFromGUID2");
    return std::wstring(L"ADM-") + text;
}

static std::wstring quote(const std::wstring &arg) {
    std::wstring result = L"\"";
    size_t slashes = 0;
    for (auto character : arg) {
        if (character == L'\\') { ++slashes; continue; }
        result.append(character == L'"' ? slashes * 2 + 1 : slashes, L'\\');
        result += character;
        slashes = 0;
    }
    return result + std::wstring(slashes * 2, L'\\') + L"\"";
}

static HWND findWindow(HDESK desktop, DWORD pid) {
    struct Search { DWORD pid; HWND found; } search{pid, nullptr};
    EnumDesktopWindows(desktop, [](HWND window, LPARAM data) -> BOOL {
        auto &search = *reinterpret_cast<Search *>(data);
        DWORD owner = 0;
        GetWindowThreadProcessId(window, &owner);
        if (owner != search.pid || !IsWindowVisible(window) || GetWindow(window, GW_OWNER)) return TRUE;
        search.found = window;
        return FALSE;
    }, reinterpret_cast<LPARAM>(&search));
    return search.found;
}

struct Bitmap {
    std::vector<DWORD> pixels;
    LONG width, height;
};

static Bitmap capture(HWND window) {
    RECT rect{};
    check(GetWindowRect(window, &rect), "GetWindowRect");
    const LONG width = rect.right - rect.left;
    const LONG height = rect.bottom - rect.top;
    if (width <= 0 || height <= 0 || width > 8192 || height > 8192) throw std::runtime_error("Unsupported window size");
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = -height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    HDC dc = CreateCompatibleDC(nullptr);
    check(dc != nullptr, "CreateCompatibleDC");
    void *pixels = nullptr;
    HBITMAP image = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (!image) { DeleteDC(dc); check(false, "CreateDIBSection"); }
    const HGDIOBJ previous = SelectObject(dc, image);
    const BOOL painted = PrintWindow(window, dc, 0x00000002 /* PW_RENDERFULLCONTENT */);
    GdiFlush();
    const auto *begin = static_cast<const DWORD *>(pixels);
    Bitmap result{{begin, begin + width * height}, width, height};
    SelectObject(dc, previous);
    DeleteObject(image);
    DeleteDC(dc);
    check(painted, "PrintWindow (application did not support inactive capture)");
    return result;
}

static void save(const wchar_t *path, const Bitmap &bitmap) {
    Handle file;
    file.value = CreateFileW(path, GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    check(file.value != INVALID_HANDLE_VALUE, "CreateFileW (output must not exist)");
    BITMAPFILEHEADER header{};
    BITMAPINFOHEADER info{};
    header.bfType = 0x4d42;
    header.bfOffBits = sizeof(header) + sizeof(info);
    info.biSize = sizeof(info);
    info.biWidth = bitmap.width;
    info.biHeight = -bitmap.height;
    info.biPlanes = 1;
    info.biBitCount = 32;
    info.biSizeImage = static_cast<DWORD>(bitmap.pixels.size() * sizeof(DWORD));
    header.bfSize = header.bfOffBits + info.biSizeImage;
    DWORD written;
    check(WriteFile(file.value, &header, sizeof(header), &written, nullptr) && written == sizeof(header) &&
        WriteFile(file.value, &info, sizeof(info), &written, nullptr) && written == sizeof(info) &&
        WriteFile(file.value, bitmap.pixels.data(), info.biSizeImage, &written, nullptr) && written == info.biSizeImage, "BMP write");
}

static void windowMessage(HWND window, UINT message, WPARAM first, LPARAM second) {
    DWORD_PTR ignored = 0;
    check(SendMessageTimeoutW(window, message, first, second, SMTO_ABORTIFHUNG | SMTO_BLOCK, 2000, &ignored) != 0,
        "Inactive window message");
}

static void privatePipeProbe(const std::wstring &name, PrivateSecurity &security) {
    const auto path = std::wstring(L"\\\\.\\pipe\\") + name;
    Handle server, client;
    server.value = CreateNamedPipeW(path.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1, 4096, 4096, 0, &security.attributes);
    check(server.value != INVALID_HANDLE_VALUE, "Create private named pipe");
    client.value = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    check(client.value != INVALID_HANDLE_VALUE, "Open private named pipe");
    check(ConnectNamedPipe(server.value, nullptr) || GetLastError() == ERROR_PIPE_CONNECTED, "Connect named pipe");
    ULONG pid = 0;
    check(GetNamedPipeClientProcessId(server.value, &pid) && pid == GetCurrentProcessId(), "Named pipe client identity");
    const char ping[] = "probe";
    char received[sizeof(ping)]{};
    DWORD size = 0;
    check(WriteFile(client.value, ping, sizeof(ping), &size, nullptr) && size == sizeof(ping), "Named pipe write");
    check(ReadFile(server.value, received, sizeof(received), &size, nullptr) && size == sizeof(ping) &&
        std::string(received) == ping, "Named pipe read");
}

template<typename Pattern>
static Pattern *pattern(IUIAutomation *automation, HWND window, PATTERNID id) {
    IUIAutomationElement *element = nullptr;
    if (FAILED(automation->ElementFromHandle(window, &element)) || !element) return nullptr;
    Pattern *result = nullptr;
    element->GetCurrentPatternAs(id, __uuidof(Pattern), reinterpret_cast<void **>(&result));
    element->Release();
    return result;
}

static void uiaProbe(HDESK desktop, HWND window) {
    // Associate this thread with the private desktop before initializing COM/UIA.
    if (!SetThreadDesktop(desktop)) throw std::runtime_error("Could not bind UIA thread to the private desktop");
    check(SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)), "COM initialization");
    IUIAutomation *automation = nullptr;
    IUIAutomationElement *element = nullptr;
    BSTR text = nullptr;
    const auto created = CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER,
        __uuidof(IUIAutomation), reinterpret_cast<void **>(&automation));
    bool found = SUCCEEDED(created) && SUCCEEDED(automation->ElementFromHandle(window, &element)) && element &&
        SUCCEEDED(element->get_CurrentName(&text)) && text && std::wstring(text) == L"ADM inactive fixture";
    SysFreeString(text);
    if (element) element->Release();
    bool invoked = false, filled = false;
    if (found) {
        auto edit = pattern<IUIAutomationValuePattern>(automation, GetDlgItem(window, 1), UIA_ValuePatternId);
        auto button = pattern<IUIAutomationInvokePattern>(automation, GetDlgItem(window, 2), UIA_InvokePatternId);
        BSTR input = SysAllocString(L"ADM UIA fill");
        filled = edit && input && SUCCEEDED(edit->SetValue(input));
        invoked = button && SUCCEEDED(button->Invoke());
        SysFreeString(input);
        if (edit) edit->Release();
        if (button) button->Release();
    }
    if (automation) automation->Release();
    CoUninitialize();
    if (!found || !filled || !invoked) throw std::runtime_error("Inactive UI Automation inspect/fill/invoke unavailable");
}

static bool clicked = false, typed = false;
static LRESULT CALLBACK fixtureWindow(HWND window, UINT message, WPARAM first, LPARAM second) {
    if (message == WM_LBUTTONUP) { clicked = true; return 0; }
    if (message == WM_CHAR && first == L'Z') { typed = true; return 0; }
    if (message == WM_PRINT || message == WM_PRINTCLIENT || message == WM_PAINT) {
        PAINTSTRUCT paint{};
        HDC dc = message == WM_PAINT ? BeginPaint(window, &paint) : reinterpret_cast<HDC>(first);
        RECT rect{};
        GetClientRect(window, &rect);
        HBRUSH brush = CreateSolidBrush(clicked && typed ? RGB(255, 32, 16) : RGB(0, 32, 255));
        FillRect(dc, &rect, brush);
        DeleteObject(brush);
        if (message == WM_PAINT) EndPaint(window, &paint);
        return 0;
    }
    return DefWindowProcW(window, message, first, second);
}

static int fixture(const wchar_t *signal) {
    wchar_t active[128];
    const std::wstring expected(signal);
    check(expected.rfind(L"Local\\ADM-{", 0) == 0 &&
        GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), UOI_NAME, active, sizeof(active), nullptr) &&
        expected.substr(6) == active, "Fixture is not on its private desktop");
    WNDCLASSW description{};
    description.lpfnWndProc = fixtureWindow;
    description.hInstance = GetModuleHandleW(nullptr);
    description.lpszClassName = L"ADMInactiveFixture";
    check(RegisterClassW(&description) != 0, "RegisterClass");
    HWND window = CreateWindowExW(0, description.lpszClassName, L"ADM inactive fixture", WS_POPUP | WS_VISIBLE,
        0, 0, 320, 240, nullptr, nullptr, description.hInstance, nullptr);
    check(window != nullptr, "CreateWindow");
    check(CreateWindowExW(0, L"Edit", L"", WS_CHILD | WS_VISIBLE | WS_TABSTOP,
        10, 10, 200, 26, window, reinterpret_cast<HMENU>(1), description.hInstance, nullptr) != nullptr, "Create edit control");
    check(CreateWindowExW(0, L"Button", L"Invoke probe", WS_CHILD | WS_VISIBLE | WS_TABSTOP,
        10, 44, 200, 26, window, reinterpret_cast<HMENU>(2), description.hInstance, nullptr) != nullptr, "Create button control");
    Handle ready;
    ready.value = OpenEventW(EVENT_MODIFY_STATE, FALSE, signal);
    check(ready.value && SetEvent(ready.value), "Fixture ready signal");
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) DispatchMessageW(&message);
    return 0;
}

static int probe(const wchar_t *output, const std::vector<std::wstring> &application = {}) {
    PrivateSecurity security;
    const auto name = uniqueName();
    HDESK desktop = CreateDesktopW(name.c_str(), nullptr, nullptr, 0,
        DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS | DESKTOP_ENUMERATE, &security.attributes);
    check(desktop != nullptr, "CreateDesktopW");
    Handle job, ready, child, thread;
    job.value = CreateJobObjectW(&security.attributes, nullptr);
    check(job.value != nullptr, "CreateJobObject");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    check(SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), "Job cleanup");
    std::wstring executable, command;
    if (application.empty()) {
        const auto readyName = std::wstring(L"Local\\") + name;
        ready.value = CreateEventW(&security.attributes, TRUE, FALSE, readyName.c_str());
        check(ready.value != nullptr && GetLastError() != ERROR_ALREADY_EXISTS, "Create fixture event");
        wchar_t path[32768];
        const DWORD chars = GetModuleFileNameW(nullptr, path, 32768);
        check(chars > 0 && chars < 32768, "GetModuleFileName");
        executable = path;
        command = quote(executable) + L" --fixture " + quote(readyName);
    } else {
        executable = application[0];
        if (executable.size() < 4 || executable[1] != L':' || executable[2] != L'\\') {
            throw std::runtime_error("Provide an absolute local executable path (e.g. C:\\Path\\app.exe)");
        }
        for (const auto &argument : application) {
            if (!command.empty()) command += L' ';
            command += quote(argument);
        }
    }
    auto desktopName = name;
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.lpDesktop = desktopName.data();
    PROCESS_INFORMATION process{};
    check(CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_SUSPENDED | CREATE_NO_WINDOW,
        nullptr, nullptr, &startup, &process), "Create private desktop process");
    child.value = process.hProcess;
    thread.value = process.hThread;
    if (!AssignProcessToJobObject(job.value, child.value)) {
        TerminateProcess(child.value, 1);
        check(false, "Assign workspace job");
    }
    check(ResumeThread(thread.value) != static_cast<DWORD>(-1), "Resume workspace process");
    if (!application.empty()) {
        const auto deadline = GetTickCount64() + 15000;
        for (;;) {
            if (HWND window = findWindow(desktop, process.dwProcessId)) {
                save(output, capture(window));
                return 0; // The workspace job closes before the probe exits.
            }
            if (GetTickCount64() >= deadline || WaitForSingleObject(child.value, 25) != WAIT_TIMEOUT) {
                throw std::runtime_error("Application did not expose a top-level window on the inactive desktop");
            }
        }
    }
    HANDLE waiting[] = {ready.value, child.value};
    check(WaitForMultipleObjects(2, waiting, FALSE, 10000) == WAIT_OBJECT_0, "Wait for private window");
    HWND window = findWindow(desktop, process.dwProcessId);
    check(window != nullptr, "EnumDesktopWindows");
    const auto before = capture(window);
    windowMessage(window, WM_LBUTTONDOWN, MK_LBUTTON, MAKELPARAM(100, 100));
    windowMessage(window, WM_LBUTTONUP, 0, MAKELPARAM(100, 100));
    windowMessage(window, WM_CHAR, L'Z', 1);
    const auto after = capture(window);
    const size_t middle = after.pixels.size() / 2 + after.width / 2;
    if ((before.pixels[middle] & 0xffffff) != 0x0020ff || (after.pixels[middle] & 0xffffff) != 0xff2010) {
        throw std::runtime_error("Inactive capture/input did not change the fixture pixels as expected");
    }
    uiaProbe(desktop, window);
    privatePipeProbe(name, security);
    save(output, after);
    check(TerminateJobObject(job.value, 0), "Terminate private workspace job");
    check(WaitForSingleObject(child.value, 10000) == WAIT_OBJECT_0, "Wait for workspace cleanup");
    std::puts("PASS: inactive Win32 window enumeration, PrintWindow, message input, UIA, private pipe and job cleanup");
    return 0;
}

int wmain(int argc, wchar_t **argv) {
    try {
        if (argc == 3 && std::wstring(argv[1]) == L"--probe") return probe(argv[2]);
        if (argc == 3 && std::wstring(argv[1]) == L"--fixture") return fixture(argv[2]);
        if (argc >= 4 && std::wstring(argv[1]) == L"--capture") return probe(argv[2], {argv + 3, argv + argc});
        std::fputs("Usage: adm-win32-probe --probe NEW_OUTPUT.bmp | --capture NEW_OUTPUT.bmp ABSOLUTE_EXE [ARGS...]\n", stderr);
        return 2;
    } catch (const std::exception &error) {
        std::fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
