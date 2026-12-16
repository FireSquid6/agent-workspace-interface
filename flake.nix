{
  description = "Isolated desktop workspaces for coding agents";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  outputs = { nixpkgs, ... }: let
    forSystems = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
    packagesFor = system: let
    pkgs = import nixpkgs { inherit system; };
    inputSeat = pkgs.pkgsStatic.stdenv.mkDerivation {
      pname = "awi-input-seat";
      version = "0.1.0";
      src = pkgs.lib.fileset.toSource { root = ./native; fileset = ./native/input-seat.c; };
      nativeBuildInputs = [ pkgs.pkg-config pkgs.wayland-scanner pkgs.libxkbcommon ];
      buildInputs = [ pkgs.pkgsStatic.wayland ];
      buildPhase = ''
        for protocol in virtual-keyboard-unstable-v1 wlr-virtual-pointer-unstable-v1; do
          xml=${pkgs.wlrctl.src}/protocol/$protocol.xml
          wayland-scanner client-header "$xml" "$protocol-client-protocol.h"
          wayland-scanner private-code "$xml" "$protocol-protocol.c"
        done
        xkbcli compile-keymap --layout us --output-format 1 > keymap
        { echo 'const char keymap_us[] = {'; od -An -v -tu1 keymap | awk '{ for (i=1; i<=NF; i++) printf "%s,", $i; print "" }'; echo '0};'; } > keymap.c
        $CC -Wall -Wextra -Werror input-seat.c keymap.c *-protocol.c \
          $(pkg-config --cflags --static --libs wayland-client) -static -o awi-input-seat
      '';
      installPhase = "install -Dm755 awi-input-seat $out/bin/awi-input-seat";
    };
    atspiPython = pkgs.python3.withPackages (packages: [ packages.dbus-python ]);
    atspiClient = pkgs.writeShellScriptBin "adm-atspi" ''
      exec ${atspiPython}/bin/python3 ${./native/atspi.py} "$@"
    '';
    atspiBus = pkgs.writeShellScriptBin "adm-atspi-bus" ''
      exec ${pkgs.at-spi2-core}/libexec/at-spi-bus-launcher "$@"
    '';
    runtimeTools = pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux (with pkgs; [
      sway grim wtype wayland-utils dbus wayvnc tigervnc wl-clipboard atspiClient atspiBus
    ]);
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
        fileset = pkgs.lib.fileset.unions [ ./src ./scripts ./package.json ./third-party ./native/macos-guest.swift ];
      };
      nativeBuildInputs = [ pkgs.bun pkgs.makeWrapper ] ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux inputSeat;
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
      '' + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
        wrapProgram $out/bin/adm --prefix PATH : ${pkgs.lib.makeBinPath runtimeTools}
      '' + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isDarwin ''
        cp native/macos-guest.swift $out/share/doc/adm/
      '';
      meta.mainProgram = "adm";
    };
    in { inherit pkgs inputSeat adm runtimeTools; };
  in {
    packages = forSystems (system: let tools = packagesFor system; in {
      default = tools.adm;
      adm = tools.adm;
    } // nixpkgs.lib.optionalAttrs tools.pkgs.stdenv.hostPlatform.isLinux { input-seat = tools.inputSeat; });
    apps = forSystems (system: {
      default = { type = "app"; program = "${(packagesFor system).adm}/bin/adm"; };
    });
    devShells = forSystems (system: let tools = packagesFor system; in {
      default = tools.pkgs.mkShell {
        packages = with tools.pkgs; [ bun typescript ] ++ lib.optionals stdenv.hostPlatform.isLinux [
          foot tools.inputSeat xvfb-run (python3.withPackages (packages: [ packages.pygobject3 ])) gtk4 gobject-introspection
        ] ++ tools.runtimeTools;
      };
    });
  };
}
