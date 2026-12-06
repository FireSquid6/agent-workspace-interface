# Embedded components

The executable embeds Bun 1.4.4, Commander 15.1.0, and a static `awi-input-seat` helper. The helper
links Wayland 1.26.0, libffi 3.8.0 and musl 1.2.6, and uses the virtual input
protocols and ASCII keymap from the wlrctl source pinned by `flake.lock`.
Their upstream license/copyright notices are included here.

Bun's notices describe its JavaScriptCore/WebKit linkage and rebuilding/relinking
instructions. To rebuild adm with your modified Bun runtime, build Bun following
those upstream instructions, then set `ADM_BUN_EXECUTABLE=/path/to/modified/bun`
when running `bun run build`. The adm TypeScript, native helper source and pinned
Nix build recipe are in this repository. Keep these notices with distributed
executables; none of these documentation files is needed at runtime.
