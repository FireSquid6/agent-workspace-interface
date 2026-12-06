# adm — Agent Desktop Manager

One private, headless Sway compositor per agent workspace. Linux x86-64 and
ARM64, TypeScript + Bun, with project-local tools pinned by `flake.lock`.

## Use

```sh
nix develop path:.
bun install --frozen-lockfile
bun run build                  # dist/adm; includes Bun and the static input helper

./dist/adm create
# {"id":"s-ABC123","directory":"/tmp/awi-1000/s-ABC123","width":1280,"height":720}

./dist/adm list
./dist/adm exec s-ABC123 foot --config=/dev/null
./dist/adm view s-ABC123
./dist/adm screenshot s-ABC123 /absolute/path/screen.png
./dist/adm click s-ABC123 100 100
./dist/adm type s-ABC123 'literal text, not shell code'
./dist/adm key s-ABC123 ctrl+shift+Return
./dist/adm destroy s-ABC123
```

Alternatively, `nix run path:. -- list` builds and runs the Nix package, or
`nix build path:.#adm` provides `result/bin/adm` with all runtime tools wired in.
During development, `bun src/cli.ts ...` supports the same commands. Commander.js
provides command parsing and help: use `adm --help` or `adm exec --help`.
Application flags after `exec SESSION COMMAND` and literal option-looking text
in `type SESSION TEXT` are passed through unchanged.

Replace the example ID with the returned ID. Commands print JSON on success;
failures print a message to stderr and exit nonzero. `exec` takes an executable
and separate arguments, not shell syntax; explicitly run `sh -c '...'` if needed.
It returns a PID once the executable starts, **not** when its window is ready.
Synchronize with your application's own readiness signal before interacting.
`type` and `key` target the focused window. Key names are XKB keysyms (`Return`,
`Escape`, `a`); optional modifiers are `ctrl`, `alt`, `shift`, `logo`.
Clicks use absolute screenshot pixels, origin top-left; optional button is
`left` (default), `middle`, or `right`.

## List and view

`adm list` prints a sorted JSON array (or `[]`), with each entry containing `id`,
`directory`, `width`, `height`, and `status`. `running` means Sway IPC responded;
`stopped` means IPC is unavailable (including missing tools); `incomplete` means
creation did not finish or metadata is unreadable. Non-running entries include
an `error`. Listing does not take the session operation lock, so a concurrent
create/destroy can appear incomplete or disappear by the next refresh.

`adm view SESSION` starts `wayvnc` inside the agent compositor and opens TigerVNC
on **your caller desktop**. It returns `{pid,socket}` once the viewer process
starts. The window is view-only, enforced by both server and viewer; agent input
continues through `click`, `type`, and `key`. Clipboard synchronization and remote
resizing are disabled, so opening a viewer does not replace your clipboard or
change the fixed agent resolution. Close the window without stopping
the workspace, and run `view` again whenever needed. Multiple viewers share one
server per workspace. Destroy stops viewers and server too.

There are **no TCP listeners or allocated VNC ports**: the VNC and control sockets
are under the session's private `run` directory. Authentication is disabled on
these user-private sockets; other processes running as your user can access them.
The viewer uses X11, so Hyprland needs XWayland enabled and `DISPLAY` set in the
terminal/menu launching `adm view`. The agent compositor itself remains pure
Wayland. `wayvnc.log` and `viewer.log` are saved alongside other session logs.

## Executable builds and releases

`nix develop path:. --command bun run build` produces one executable, `dist/adm`,
with Bun and a matching **statically linked** native input helper embedded. No Bun
installation or helper sidecar is required to run it. Build natively on the
architecture you need; cross-building a CLI with a mismatched native helper is
not supported.

Sway, swaymsg, grim, wtype, wayland-info and dbus-run-session are still runtime
dependencies; viewing also requires wayvnc 0.10+ (Unix-address syntax) and
TigerVNC's `vncviewer`. The Nix package wraps all of these dependencies. A binary
built with Nix's Bun retains its Nix runtime linkage and needs its store closure;
use the Nix package for installation rather than copying that binary elsewhere.
Set `ADM_BUN_EXECUTABLE` to a matching upstream Bun executable at build time to
embed the upstream runtime instead. Official x86-64 builds require an AVX2 CPU.

`.github/workflows/release.yml` tests/builds natively on GitHub's Linux x86-64 and
ARM64 runners, using upstream Bun for portable release binaries and the static
helper from Nix. Every push/PR/manual run uploads executable tarballs and SHA-256
checksums; pushing a `v*` tag also publishes them to a GitHub release. Each archive
contains a single executable named `adm` plus third-party license notices (not
runtime sidecars). These release binaries still need the
external desktop tools listed above and a compatible glibc Linux host.

## Isolation and lifecycle

- Always a 1280×720 `HEADLESS-1` output, scale 1, software rendering. No physical
  outputs or input backend, no inherited human display/socket environment, no X11.
- Each session has private Wayland, Sway IPC, and D-Bus sockets, HOME, XDG
  config/cache/data/state/runtime directories, and temporary files. Session
  directories live in a user-owned mode-0700 `/tmp/awi-UID` directory.
- Creation verifies the output, screencopy and virtual keyboard/pointer protocols,
  and keyboard/pointer seat capabilities before returning. Failed creation and
  SIGINT/SIGTERM during creation clean up processes and temporary state.
- A tiny `awi-input-seat` native helper holds virtual keyboard/pointer devices
  open. Without persistent capabilities, newly launched Wayland apps can miss
  clicks or initial keystrokes while binding input devices. It injects no kernel
  input; clicks go through the private Sway IPC socket, typing through `wtype`.
- Session operations are serialized with a directory lock; a concurrent command
  fails instead of racing destroy. After an uncatchable CLI crash, remove the
  session's `lock` directory only after confirming no operation is still running.
- `compositor.log`, `input-seat.log`, and `apps.log` are in the returned directory.
  Sessions persist after the CLI exits; callers must destroy them in `finally`.
  Destroy forcibly kills processes with the private inherited session token,
  including detached descendants, waits for their exit, then deletes **all session
  state and logs**. Save anything needed outside the session first. Partially
  created sessions retain `session.json` so they can be destroyed after a crash.

**This is display isolation, not a security sandbox.** Apps run as your user and
can access the host filesystem, network, other same-user processes, and explicitly
chosen host sockets. HOME/XDG separation avoids ordinary shared app profiles;
it does not enforce access controls or isolate audio. Do not run untrusted apps
or rely on this to protect secrets. Cleanup relies on readable `/proc` environment
records and inheritance of `AWI_SESSION_TOKEN`; programs that strip that token,
change privilege, or deliberately escape are outside this lifecycle guarantee.
Uncatchable termination during creation can leave a session requiring manual
destroy. There is no browser profile customization, Hyprland integration, remote
service, or sandbox implementation in this initial interface.

## Checks

```sh
nix develop path:. --command bun test
nix develop path:. --command tsc
nix develop path:. --command bun run smoke
nix develop path:. --command bun run build
nix develop path:. --command bun run smoke:view
```

The unit tests use mocked subprocesses (no timing assertions). The real smoke
check starts **two fresh headless compositors**, launches a terminal input probe
in each, waits for explicit file events, verifies screenshot PNG dimensions,
mouse reports, literal text, modifier keys and Return, checks the second app
received no input, and verifies destruction also removes detached descendants.
It never targets the live desktop. A watchdog only prevents a broken smoke from
hanging indefinitely. PNGs, compositor logs, and captured input are retained in
the printed `/tmp/awi-smoke-*` directory; compositor/session state is cleaned up.

The viewer smoke tests the **compiled executable**: create/list/view/destroy,
embedded helper extraction, VNC handshake, an actual TigerVNC window on private
Xvfb (never the live desktop), continuous framebuffer updates, server reuse,
view-only flags, close-without-destroy, and process/list cleanup. Viewer logs are
retained in the printed `/tmp/adm-view-smoke-*` directory.
