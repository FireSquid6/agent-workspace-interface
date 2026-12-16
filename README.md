# adm — Agent Desktop Manager

ADM owns an isolated desktop for trusted applications. On Linux each workspace
is a separate headless Sway session, **not a container**: applications can open
and edit host project files directly. ADM does not inject into the host display.
The standalone `adm view` remains an explicit, read-only viewer on the caller's
desktop. See [platform coverage](docs/platforms.md) for the experimental macOS
Tart backend and the Windows Win32 probe.

## Linux quick start

```sh
nix develop path:.
bun install --frozen-lockfile
bun run build

./dist/adm capabilities
./dist/adm create --name editor --width 1280 --height 720
# {"id":"n-editor","directory":"/tmp/awi-1000/n-editor","width":1280,"height":720,"name":"editor"}
./dist/adm info editor
./dist/adm exec --cwd "$PWD" editor foot --config=/dev/null
./dist/adm wait-window editor --app-id foot
./dist/adm screenshot editor "$PWD/screen.png"
./dist/adm view editor       # only when a person wants the standalone viewer
./dist/adm destroy editor
```

`nix run path:. -- list` uses the packaged binary and runtime closure. Source
development also supports `bun src/cli.ts`. Use `adm --help` and subcommand
help. Commands print JSON, or a diagnostic on stderr with a nonzero exit code.
Omit `--name` for a generated `s-XXXXXX` ID; a named workspace has canonical ID
`n-NAME` and can also be addressed by `NAME`. Names are lowercase ASCII, 1–30
characters, beginning with a letter; digits and hyphens are allowed, with `s-`
and `n-` reserved. A duplicate name fails; it never opens an existing session.

- `list` reports `id`, `directory`, dimensions, name (if set), and `running`,
  `stopped`, or `incomplete`. `info` adds backend and capabilities, and queries
  live Linux geometry. `resize SESSION WIDTH HEIGHT` changes the Linux output.
- `exec [--cwd DIR] SESSION COMMAND [ARG...]` preserves argv, including flags
  and literal separators after the command. Put ADM's `--cwd` before `SESSION`.
  Default working directory is the private HOME. PID means launch, **not**
  readiness. `processes SESSION` lists owned PIDs and names; `logs SESSION
  [apps|compositor|input-seat|wayvnc|viewer|control]` reads a private log tail.
- `windows SESSION` returns window IDs, application IDs, titles, PIDs, bounds,
  focus, visibility, floating/minimized and fullscreen state. `wait-window`
  uses Sway events and current state, with `--id`, `--pid`, `--app-id`, and/or
  `--title` (substring); specify at least one. `--timeout` is in milliseconds.
  `window focus|maximize|minimize|restore|fullscreen|close|move|resize SESSION ID`
  operates on an explicit window. `move` takes x/y; `resize` takes width/height;
  `fullscreen` accepts `on`/`off`. Sway maximization fits a floating window to
  the output; applications can impose size increments. `window screenshot
  SESSION ID FILE` crops the visible compositor output, including any overlap;
  it does not reveal obscured, minimized, or off-screen content.
- Input uses native screenshot pixels from the top left. `move`, `click`,
  `double-click`, `drag SESSION X Y TO_X TO_Y [BUTTON]`, and `scroll SESSION DX DY`
  target that workspace. Scroll values are signed wheel steps (positive down or
  right). Buttons are `left`, `middle`, `right`. `type` writes literal text;
  `key` takes an XKB keysym with optional `ctrl+alt+shift+logo` modifiers. Held
  input uses `key-down/up` and `button-down/up`; `release-input` releases all
  inputs latched by those CLI commands, including after a script exits early.
  Held keys use common US physical XKB names (`a`, `Return`, `Shift_L`, etc.).
- `clipboard read|write|clear SESSION [TEXT]` uses the private Wayland text
  selection. Empty selection is `{ "text": null }`. `accessibility snapshot`,
  `inspect`, `click`, and `fill` use AT-SPI when present. References are valid
  only on that session's accessibility bus and may become stale. Applications
  without accessibility support still work through screenshots and input.

## Streaming and control

`adm stream SESSION` returns `{protocol:"rfb",transport:"unix",socket,width,height,readOnly:true}`.
It does not launch a viewer or bind a TCP port. `adm view SESSION` opens
TigerVNC against that same server on caller X11/XWayland; clipboard sync and
remote resizing are disabled. Closing a viewer does not close the workspace.
An explicit ADM resize rotates the WayVNC server; invoke `stream` again and
reconnect. Fitting a pane should not resize the compositor.

`adm control SESSION` starts or reuses a private JSON-RPC endpoint for persistent
input, window events and other session operations. In the public protocol,
held inputs belong to a connection and are released when it disconnects.
See [protocol v1](docs/control.md) and the [Herdr pane contract](docs/herdr-integration.md).

## Isolation and lifecycle

- Sway uses one headless output, software rendering, no physical input backend
  and no XWayland. Each session gets private HOME, XDG directories, Wayland,
  Sway IPC, D-Bus and, when available, AT-SPI. A persistent virtual input seat
  runs inside that same compositor, not through kernel input injection.
- The registry defaults to the user-owned mode-0700 `/tmp/awi-UID`. Clients may
  choose their own short absolute mode-0700 `ADM_RUNTIME_DIR` (ASCII letters,
  digits, `.`, `_`, `-` and `/`); pass the same setting to every CLI invocation
  for that namespace. Long paths/names are rejected due to Unix socket limits.
- Local sockets are under mode-0700 session directories. **Same-user processes
  can reach them.** These are not safe to expose over TCP or to grant to an
  untrusted client. Public session output omits private execution environment
  and cleanup tokens. Logs may contain application output; read them explicitly.
- Each mutating operation takes a per-session lock. A competing command can
  fail instead of racing destruction. After an uncatchable CLI crash, remove
  a stale lock only after confirming no operation is running. Missing targets
  fail; `destroy` is not a wildcard, a sweep, or an idempotent missing-target call.
- `destroy` matches the private inherited token, signals owned Linux tasks by
  pidfd to avoid signaling a reused PID, and removes all private session state
  and logs. This needs Linux pidfds and glibc with the pidfd wrappers (2.36+).
  Save artifacts before destroying. Project edits outside the session survive.
  If teardown fails, keep the mapping and retry. Token-stripping or privileged
  apps can escape tracking. HOME/XDG separation is not a filesystem, network,
  audio, or same-user security boundary. Do not run untrusted applications.

## Builds and checks

```sh
nix build path:.#adm
nix develop path:. --command bash -c '
  tsc && bun test && bun run build && bun run smoke && bun run smoke:view &&
  export ADM_EXECUTABLE=dist/adm &&
  bun run smoke:pane && bun run smoke:control && bun run smoke:accessibility
'
```

Linux builds include Bun and a static, architecture-matched input helper. They
still need Sway, swaymsg, grim, wtype, wayland-info and dbus-run-session.
Streaming needs WayVNC 0.10+; standalone viewing also needs TigerVNC, clipboard
needs wl-clipboard, and accessibility needs the two AT-SPI wrappers provided
by the Nix package. Nix links Bun to its store closure; release builds set
`ADM_BUN_EXECUTABLE` to an upstream Bun executable. Official Linux x86-64
artifacts require AVX2. See [native building and verification](docs/platforms.md)
for Windows and macOS. Release archives remain Linux-only.

Smokes create only their own sessions. The viewer smoke launches on private
Xvfb, never the human GUI. The pane smoke reads actual Raw RFB framebuffer data
from two distinct sessions; the control smoke exercises input release and
window events; the accessibility smoke drives a GTK fixture through AT-SPI.
Optional runtime checks never silently fall back to another OS or host display.
