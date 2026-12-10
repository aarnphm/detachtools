{
  inputs,
  pkgs,
}: let
  inherit (inputs) self;
  inherit (inputs.nixpkgs) lib;
  system = pkgs.stdenv.hostPlatform.system;
  packages = {
    inherit (pkgs) lambda aws-credentials gvim;
    inherit (inputs.switchboard.packages.${system}) switchboard;
    fh = inputs.fh.packages.${system}.default;
  };
  preCommit = inputs.git-hooks.lib.${system}.run {
    src = builtins.path {
      path = ../.;
      name = "source";
    };
    hooks = {
      alejandra.enable = true;
      statix.enable = true;
    };
  };
in {
  inherit packages;
  formatter = pkgs.alejandra;

  apps =
    lib.mapAttrs (name: drv: {
      type = "app";
      program = "${drv}${drv.passthru.exePath or "/bin/${name}"}";
      meta = {
        mainProgram = name;
        description = "tooling system, with ${name}";
      };
    }) {
      inherit (pkgs) lambda aws-credentials bootstrap;
      inherit (packages) switchboard;
    };

  checks =
    {
      # Sandboxed Linux builders may have no PTY for colored hook output.
      pre-commit-check = preCommit.overrideAttrs {NO_COLOR = "1";};
      git-signing =
        pkgs.runCommand "git-signing-test" {
          nativeBuildInputs = [pkgs.bash pkgs.git pkgs.gnupg pkgs.jq pkgs.python3];
        } ''
          export HOME="$TMPDIR"
          python3 ${self}/tests/test_git_signing.py
          touch "$out"
        '';
    }
    // lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
      switchboard-config =
        pkgs.runCommand "switchboard-config-test" {
          nativeBuildInputs = [pkgs.python3 pkgs.coreutils];
          SWITCHBOARD_TEST_BINARY = "${packages.switchboard}/bin/switchboard";
        } ''
          export HOME="$TMPDIR"
          python3 ${self}/tests/test_switchboard_config.py
          touch "$out"
        '';
    };

  devShells.default = pkgs.mkShell {
    inherit (preCommit) shellHook;
    buildInputs = preCommit.enabledPackages ++ [pkgs.python3];
  };
}
