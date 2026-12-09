{
  config,
  inputs,
  lib,
  pkgs,
  ...
}: let
  cfg = config.switchboardTrial;
  upstreamPackage = inputs.switchboard.packages.${pkgs.stdenv.hostPlatform.system}.switchboard;
  configFile = (pkgs.formats.toml {}).generate "switchboard-config.toml" {
    policy.write = "deny";
    auth.github_personal = {
      provider = "github";
      kind = "gh_cli";
      account = cfg.githubAccount;
    };
    namespace.github.personal = {
      provider = "github";
      account = cfg.githubAccount;
      auth = "github_personal";
      default_read = true;
      state_dir = "${config.xdg.configHome}/gh";
    };
  };
in {
  options.switchboardTrial = {
    enable = lib.mkEnableOption "read-only Switchboard GitHub trial using the existing gh login";
    githubAccount = lib.mkOption {
      type = lib.types.str;
      default = config.home.username;
      description = "GitHub account label for the existing gh login.";
    };
    package = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      default = pkgs.symlinkJoin {
        name = "switchboard";
        paths = [upstreamPackage];
        nativeBuildInputs = [pkgs.makeWrapper];
        postBuild = ''
          wrapProgram "$out/bin/switchboard" --prefix PATH : ${lib.makeBinPath [pkgs.gh]}
        '';
      };
      description = "Pinned Switchboard with gh on its runtime PATH.";
    };
    configPackage = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      default = pkgs.writeShellApplication {
        name = "switchboard-config";
        runtimeInputs = [pkgs.coreutils];
        text = ''
          if [ "$#" -ne 0 ]; then
            echo "Usage: switchboard-config (validate and install only when config.toml is absent)"
            case "$*" in -h|--help) exit 0 ;; *) exit 2 ;; esac
          fi
          set -- ${configFile} ${lib.escapeShellArg "${config.xdg.configHome}/switchboard/config.toml"} ${cfg.package}/bin/switchboard
          ${builtins.readFile ./switchboard-config.sh}
        '';
      };
      description = "Validate and install the initial config without replacing existing hand configuration.";
    };
  };

  config = lib.mkIf cfg.enable {
    home.packages = [cfg.package cfg.configPackage];
    home.activation.switchboardConfig = lib.hm.dag.entryAfter ["writeBoundary"] ''
      run ${cfg.configPackage}/bin/switchboard-config
    '';
  };
}
