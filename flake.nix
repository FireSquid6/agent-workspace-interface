{
  description = "Isolated headless Wayland workspaces for coding agents";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  outputs = { nixpkgs, ... }: let
    forSystems = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ];
    packagesFor = system: let
    pkgs = import nixpkgs { inherit system; };
    inputSeat = pkgs.pkgsStatic.stdenv.mkDerivation {
      pname = "awi-input-seat";
      version = "0.1.0";
      src = ./native;
      nativeBuildInputs = [ pkgs.pkg-config pkgs.wayland-scanner ];
      buildInputs = [ pkgs.pkgsStatic.wayland ];
      buildPhase = ''
        for protocol in virtual-keyboard-unstable-v1 wlr-virtual-pointer-unstable-v1; do
          xml=${pkgs.wlrctl.src}/protocol/$protocol.xml
          wayland-scanner client-header "$xml" "$protocol-client-protocol.h"
          wayland-scanner private-code "$xml" "$protocol-protocol.c"
        done
        $CC -Wall -Wextra -Werror input-seat.c *-protocol.c \
          ${pkgs.wlrctl.src}/ascii_raw_keymap.c \
          $(pkg-config --cflags --static --libs wayland-client) -static -o awi-input-seat
      '';
      installPhase = "install -Dm755 awi-input-seat $out/bin/awi-input-seat";
    };
    runtimeTools = with pkgs; [ sway grim wtype wayland-utils dbus wayvnc tigervnc ];
    commander = pkgs.fetchurl {
      url = "https://registry.npmjs.org/commander/-/commander-${(builtins.fromJSON (builtins.readFile ./package.json)).dependencies.commander}.tgz";
      # Integrity from bun.lock; Commander has no runtime dependencies.
      hash = "sha512-cgnQ88TRrWcC7pVq46RzJVRMktu3W2RcbnoidnfBsl1bmDCBwJS/udcIZpKoCrbAYYaCqsz1yZCVIgbIaU3ddQ==";
    };
    adm = pkgs.stdenvNoCC.mkDerivation {
      pname = "adm";
      version = (builtins.fromJSON (builtins.readFile ./package.json)).version;
      src = pkgs.lib.fileset.toSource {
        root = ./.;
        fileset = pkgs.lib.fileset.unions [ ./src ./scripts ./package.json ./third-party ];
      };
      nativeBuildInputs = [ pkgs.bun pkgs.makeWrapper inputSeat ];
      buildPhase = ''
        mkdir -p node_modules/commander
        tar -xzf ${commander} -C node_modules/commander --strip-components=1
        bun run build
      '';
      doCheck = true;
      checkPhase = "dist/adm --version";
      installPhase = ''
        install -Dm755 dist/adm $out/bin/adm
        mkdir -p $out/share/doc/adm
        cp -r third-party $out/share/doc/adm/
        wrapProgram $out/bin/adm --prefix PATH : ${pkgs.lib.makeBinPath runtimeTools}
      '';
      meta.mainProgram = "adm";
    };
    in { inherit pkgs inputSeat adm runtimeTools; };
  in {
    packages = forSystems (system: let tools = packagesFor system; in {
      default = tools.adm;
      adm = tools.adm;
      input-seat = tools.inputSeat;
    });
    apps = forSystems (system: {
      default = { type = "app"; program = "${(packagesFor system).adm}/bin/adm"; };
    });
    devShells = forSystems (system: let tools = packagesFor system; in {
      default = tools.pkgs.mkShell {
        packages = with tools.pkgs; [
          bun foot typescript tools.inputSeat xvfb-run
        ] ++ tools.runtimeTools;
      };
    });
  };
}
