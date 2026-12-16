# Embedded components

The single executable embeds Bun 1.4.4 and Commander 15.1.0. Linux builds also
embed a static `awi-input-seat` helper that links Wayland 1.26.0, libffi 3.8.0 and
musl 1.2.6, uses wlrctl's virtual input protocol definitions, and includes a
US keymap generated from xkeyboard-config at build time. The Nix inputs are
pinned by `flake.lock`; `XKeyboardConfig-COPYING` is the upstream 2.49 notice.

Bun's notices describe its JavaScriptCore/WebKit linkage and rebuilding/relinking
instructions. To rebuild adm with your modified Bun runtime, build Bun following
those upstream instructions, then set `ADM_BUN_EXECUTABLE=/path/to/modified/bun`
when running `bun run build`. The adm TypeScript, native helper source and pinned
Nix build recipe are in this repository. Keep these notices with distributed
executables; none of these documentation files is needed at runtime.
