{
  config,
  lib,
  pkgs,
  ...
}:
with lib; let
  fzfComplete = with pkgs;
    writeProgram "fzf_complete_realpath.zsh" {
      replacements = {
        bat = lib.getExe bat;
        hexyl = lib.getExe hexyl;
        tree = lib.getExe tree;
        catimg = lib.getExe catimg;
      };
      dir = ".";
    }
    ./config/fzf_complete_realpath.zsh.in;
in {
  options.zsh = {
    enable = mkOption {
      type = types.bool;
      default = false;
      description = mdDoc ''Zsh for MacOS'';
    };
  };

  config = mkIf config.zsh.enable {
    programs.zsh = {
      enable = true;
      enableVteIntegration = true;
      shellAliases.sudo = "nocorrect sudo";
      history = {
        expireDuplicatesFirst = true;
        ignoreDups = true;
        path = "${config.home.homeDirectory}/.local/share/zsh/history";
        save = 100000;
        size = 100000;
      };
      completionInit = ''
        autoload -U compinit && compinit
        autoload -U bashcompinit && bashcompinit
      '';
      initContent = lib.mkOrder 550 ''
        # Override zsh's completion for the system w command, including in non-login shells.
        fpath=("${pkgs.worktree-manager}/share/zsh/site-functions" $fpath)
        ${lib.getExe pkgs.any-nix-shell} zsh --info-right | source /dev/stdin
        source ${pkgs.zsh-dix}/share/zsh/dix.plugin.zsh
        [[ -d ${config.home.homeDirectory}/.ghcup ]] && source ${config.home.homeDirectory}/.ghcup/env

        sourceModular() {
          local modularPath="${config.home.sessionVariables.WORKSPACE}/modular"
          [[ -f "$modularPath/utils/start-modular.sh" ]] || return
          if [[ -n "''${IN_NIX_SHELL:-}" ]]; then
            case "$PWD/" in
              "$modularPath"/*) ;;
              *) return ;;
            esac
          fi

          PATH="${lib.makeBinPath [pkgs.python3]}:$PATH"
          source "$modularPath/utils/start-modular.sh"
        }
        sourceModular
        unset -f sourceModular

        gardep() {
          emulate -L zsh
          set -euo pipefail

          local commitMessage="''${*:-}"
          if [[ -z "$commitMessage" ]]; then
            print -u2 'usage: gardep "fix: message"'
            return 2
          fi

          ${lib.getExe pkgs.git} add .
          ${lib.getExe pkgs.git} commit -S --signoff -svm "$commitMessage"
          ${lib.getExe pkgs.git} push

          local siteRepo="$HOME/workspace/aarnphm.github.io"
          if [[ ! -d "$siteRepo" ]]; then
            print -u2 "gardep: missing repo at $siteRepo"
            return 1
          fi

          pushd "$siteRepo" >/dev/null
          {
            ${lib.getExe pkgs.git} pull
            ${lib.getExe pkgs.pnpm} upgrade
            command bash deploy.sh
          } always {
            popd >/dev/null
          }
        }

        gcmmp() {
          emulate -L zsh
          set -euo pipefail

          local commitMessage="''${*:-}"
          if [[ -z "$commitMessage" ]]; then
            print -u2 'usage: gcmmp "fix: message"'
            return 2
          fi

          ${lib.getExe pkgs.git} commit -S --signoff -svm "$commitMessage"
          ${lib.getExe pkgs.git} push
        }

        if [ -d ${config.home.sessionVariables.WORKSPACE}/garden ]; then
          if [ -z "$DISABLE_CHDIR" ]; then
            cd ${config.home.sessionVariables.WORKSPACE}/garden || return
          fi
        fi
      '';
      plugins = [
        {
          name = "fzf-tab";
          src = pkgs.fetchFromGitHub {
            owner = "Aloxaf";
            repo = "fzf-tab";
            rev = "v1.1.2";
            hash = "sha256-Qv8zAiMtrr67CbLRrFjGaPzFZcOiMVEFLg1Z+N6VMhg=";
          };
        }
        {
          name = "F-Sy-H";
          src = pkgs.fetchFromGitHub {
            owner = "z-shell";
            repo = "F-Sy-H";
            rev = "v1.67";
            hash = "sha256-zhaXjrNL0amxexbZm4Kr5Y/feq1+2zW0O6eo9iZhmi0=";
          };
        }
      ];
      envExtra = ''
        # Ubuntu's global zshrc runs compinit before our completion paths are set.
        skip_global_compinit=1

        zmodload zsh/mapfile

        bwpassfile="${config.home.homeDirectory}/bw.pass"
        if [[ -f "$bwpassfile" ]]; then
          bitwarden=("''${(f@)mapfile[$bwpassfile]}")
          export BW_MASTER=$bitwarden[1]
          export BW_CLIENTID=$bitwarden[2]
          export BW_CLIENTSECRET=$bitwarden[3]
        fi

        source ${fzfComplete}/fzf_complete_realpath.zsh
        export ZEROBREW_DIR=${config.home.homeDirectory}/.zerobrew
        export ZEROBREW_BIN=${config.home.homeDirectory}/.local/bin
      '';
      profileExtra = let
        sites = [
          "${pkgs.activate-box}/share/zsh/site-functions"
          "${pkgs.zsh-dix}/share/zsh/site-functions"
          "${pkgs.zsh-completions}/share/zsh/site-functions"
          "${config.home.sessionVariables.WORKSPACE}/agents/tools/completions"
          "${config.home.homeDirectory}/.stripe"
        ];
      in
        pkgs.concatStringsSepNewLine [
          (concatStrings (map (sitePath: "fpath+=${sitePath}\n") sites))
        ];
    };
  };
}
