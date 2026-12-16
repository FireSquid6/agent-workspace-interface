# Platform coverage and native checks

| Host | Isolated workspace | Verification / limitations |
|---|---|---|
| Linux | Independent, headless Sway sessions; direct host project access | Verified on x86-64 with two compositors, private Xvfb viewer, Raw RFB, control input/release and window events, and GTK AT-SPI. ARM64 is in the Linux CI matrix; not executed in this worktree. |
| Apple silicon macOS 14+ | Experimental Tart backend; local prepared macOS VM cloned per session, optional explicit project share; guest exec, PNG, click and AX when available | CLI arguments and package evaluation checked on Linux. No native SDK compilation or real VM boot tested here. No RFB, standalone view, live resize, Wayland-style window API, or ADM persistent control endpoint. |
| Windows | Standalone Win32 desktop-object prototype, with inactive capture and message input on a fixture; private named-pipe and UIA probes | x86-64 and ARM64 PE cross-builds checked on Linux. Native GUI/runtime unverified. ADM `create` fails closed on Windows: no stable persistent registry, renderer, general input backend, or Windows VM fallback is shipped. |

## macOS: prepare an image on supported hardware

Use a recent Tart version that supports `exec`, local `import`/`clone`, and the
`--no-graphics` and guest device flags used here. Requires a real Apple silicon
Mac with Virtualization.framework permitted, enough local disk and RAM for a VM,
and an **existing local export of a macOS guest**. ADM does not fetch images,
use SSH, supply login credentials, or boot Linux in place of macOS.

Prepare a guest using your normal image process. Install and start the Tart
Guest Agent in the logged-in guest GUI account. Build `native/macos-guest.swift`
with the macOS SDK, sign it for a stable guest identity as appropriate, and
include it at `/usr/local/bin/adm-macos-guest` in the prepared image. The helper
refuses non-Apple-virtual hardware and non-GUI/root contexts. Grant its Screen
Recording and Accessibility/event-posting permissions **inside the guest** for
visual capture and control. The helper only checks permissions; it does not
request them at runtime or read the host screen. Export the prepared Tart image
locally (`tart export PREPARED /absolute/prepared.tvm`). Verify these prerequisites
on the target image and exact Tart version before relying on it.

```sh
# Compile only; this does not launch or request access to a desktop.
xcrun swiftc -target arm64-apple-macosx14.0 native/macos-guest.swift -o dist/adm-macos-guest
bun install --frozen-lockfile
bun run build

# On the eligible host, with a prepared local archive:
adm create --name mac-project --image /absolute/prepared.tvm --project /absolute/project
adm info mac-project
adm exec --cwd /absolute/project mac-project /usr/bin/open -a TextEdit
adm screenshot mac-project /absolute/guest-screen.png
adm accessibility snapshot mac-project
adm destroy mac-project
```

`ADM_MACOS_IMAGE` is an alternative to `--image`. ADM imports a local template
into a unique `TART_HOME` inside the session, checks that Tart reports `darwin`,
clones it, removes the private template, and starts it headlessly without host
clipboard, audio, USB or VNC. The private Tart Guest Agent channel stays within
that VM. Each guest has its own filesystem; only `--project` is shared
read/write, mounted at `/Volumes/My Shared Files/project` with Tart's default
mount tag. Use the exact host share path (or a descendant) with `exec --cwd` to
map it to the guest; other absolute paths refer to the guest. PIDs are guest PIDs;
apps write guest logs. Destroy stops and removes only the clone in that session's
registry. An uncatchable interruption can leave a private record requiring
manual recovery; never clean unrelated Tart registries.

Use `--suspendable` at creation to opt in on a supported host/guest combination.
`adm suspend ID` waits for Tart's suspended state. `adm resume ID` boots the
same clone and waits for guest readiness. This requires the selected hardware,
macOS guest version, and virtual device setup to support saved state; failure
is reported, not replaced with a fresh VM. Destroy deletes saved state.

On eligible hardware, the opt-in isolated smoke is
`ADM_MACOS_TEST_IMAGE=/absolute/prepared.tvm bun run test/macos-smoke.ts`.
It creates two clones, checks the project shares, exec argv, captures, AX,
and independent teardown. Set `ADM_MACOS_TEST_SUSPEND=1` to include suspend
and resume on a supported combination. Direct guest click/AX action fidelity
must also be checked against the native apps you intend to use. These checks
require approved Apple hardware and guest permissions; CI compiles the CLI
and Swift helper but does not boot images.

## Windows: verify the inactive desktop probe

On Windows 10/11 with a logged-on test user allowed to create desktop objects,
build with Visual Studio C++ Build Tools and SDK, or cross-build the probe with
Zig. A Linux cross-build is **not** validation of `PrintWindow`, UI Automation,
or application behavior on an inactive desktop.

```sh
# Linux cross-build (compile/link only)
mkdir -p dist
zig c++ -target x86_64-windows-gnu -municode -std=c++17 -Wall -Wextra -Werror \
  native/windows-desktop.cpp -o dist/adm-win32-probe.exe \
  -luser32 -lgdi32 -ladvapi32 -lole32 -loleaut32
```

```powershell
# In an x64 Visual Studio developer shell on the authorized Windows test host
cl /nologo /std:c++17 /EHsc /Fe:adm-win32-probe.exe native\windows-desktop.cpp user32.lib gdi32.lib advapi32.lib ole32.lib oleaut32.lib
.\adm-win32-probe.exe --probe new-capture.bmp
.\adm-win32-probe.exe --capture another-new-capture.bmp 'C:\Path\TrustedApp.exe' --literal-argument
```

The fixture self-check creates a randomly named user-private desktop and
starts a private fixture in a kill-on-close Job Object before it can run.
It enumerates that desktop only, captures an inactive HWND with `PrintWindow`,
sends messages to that HWND only, checks pixel changes, probes a same-user
local-only named pipe, and attempts UIA inspection, fill and invoke on that
private fixture. `--capture` similarly launches an explicit trusted executable,
waits for a visible HWND in the launched process, captures it once and tears it
down. Neither mode calls `SwitchDesktop`, `SendInput`, captures a desktop DC, or
uses the active human desktop as a fallback. An arbitrary trusted app can still
access host state under the same user. Use a fresh profile when applicable, and
do not probe single-instance apps that could delegate to a running host instance.

Many GPU/composited apps do not produce useful `PrintWindow` output; apps that
consume raw input or require a foreground desktop may ignore targeted window
messages. The native test still needs real Windows to establish where these
limits apply and whether UIA works on the installed system. A production VM
fallback would need an existing Windows image and approved local Windows
virtualization/guest control with private streaming; none was available here.
The proof-of-concept pipe is not a production ADM JSON-RPC server. No native
Windows live test, VM provisioning, or host input/display test was performed.
