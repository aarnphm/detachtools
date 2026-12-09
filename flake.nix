{
  description = "appl-mbp16 and adjacents setup for Aaron";

  inputs = {
    # system
    nixpkgs.url = "github:NixOS/nixpkgs/master";
    nix-darwin = {
      url = "github:LnL7/nix-darwin/master";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    home-manager = {
      url = "github:nix-community/home-manager/master";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # utilities
    git-hooks = {
      url = "github:cachix/git-hooks.nix/master";
      inputs = {
        nixpkgs.follows = "nixpkgs";
      };
    };
    fh.url = "https://flakehub.com/f/DeterminateSystems/fh/*";

    # packages
    switchboard = {
      url = "github:jessfraz/switchboard";
      inputs = {
        nixpkgs.follows = "nixpkgs";
        naersk.inputs.nixpkgs.follows = "nixpkgs";
        rust-overlay.inputs.nixpkgs.follows = "nixpkgs";
      };
    };
    nix-homebrew = {
      url = "github:zhaofengli-wip/nix-homebrew";
    };
    neovim = {
      url = "github:nix-community/neovim-nightly-overlay";
      inputs = {
        nixpkgs.follows = "nixpkgs";
      };
    };
    rex = {
      url = "https://pkgs.superlogical.com/rex/nix/snapshot.tar.gz";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  # meta function: https://github.com/NixOS/nixpkgs/blob/master/lib/meta.nix
  outputs = {
    self,
    nix-darwin,
    nixpkgs,
    home-manager,
    git-hooks,
    fh,
    neovim,
    ...
  } @ inputs: let
    overlays =
      # additional packages
      [
        neovim.overlays.default
        nix-darwin.overlays.default
      ]
      # custom overlays
      ++ (import ./overlays {inherit self;});
    forPackages = system:
      import nixpkgs {
        inherit system overlays;
        config = {
          allowUnfree = true;
          allowBroken = true;
          allowUnsupportedSystem = true;
        };
      };
  in
    builtins.foldl' nixpkgs.lib.recursiveUpdate {
      # NOTE: This will change some of your default packages, so proceed with CAUTION.
      overlays.default = nixpkgs.lib.composeManyExtensions overlays;

      darwinConfigurations =
        nixpkgs.lib.mapAttrs (
          configName: {
            user,
            computerName ? configName,
            hostName ? computerName,
            dns ? [],
            enableOpam ? true,
            enableSbx ? false,
            enableSwitchboard ? false,
            gitSigningKey ? null,
            rexSigningHosts ? {},
            claudeAutoCompactWindow ? null,
            agentHistoryHosts ? [],
          }:
            nix-darwin.lib.darwinSystem rec {
              system = "aarch64-darwin";
              pkgs = forPackages system;
              specialArgs = {inherit self inputs pkgs user computerName hostName dns enableOpam enableSbx;};
              modules = [
                home-manager.darwinModules.home-manager
                {
                  home-manager = {
                    useGlobalPkgs = true;
                    useUserPackages = true;
                    users."${user}" = {
                      imports = [./hm];
                      git = {inherit rexSigningHosts;} // nixpkgs.lib.optionalAttrs (gitSigningKey != null) {signingKey = gitSigningKey;};
                      agentHistorySync.hosts = agentHistoryHosts;
                      switchboardTrial.enable = enableSwitchboard;
                      home.sessionVariables = nixpkgs.lib.optionalAttrs (claudeAutoCompactWindow != null) {
                        CLAUDE_CODE_AUTO_COMPACT_WINDOW = claudeAutoCompactWindow;
                      };
                    };
                    backupFileExtension = "backup-from-hm";
                    extraSpecialArgs = specialArgs;
                    verbose = true;
                  };
                }
                inputs.nix-homebrew.darwinModules.nix-homebrew
                {
                  nix-homebrew = {
                    inherit user;
                    enable = true;
                    enableRosetta = true;
                    autoMigrate = true;
                    extraEnv = {
                      HOMEBREW_NO_ANALYTICS = "1";
                    };
                  };
                }
                ./darwin
              ];
            }
        ) {
          appl-mbp16 = {
            user = "aarnphm";
            rexSigningHosts.G1WLYJLVP6 = {
              host = "appl-nv";
              signingKey = "338680B12852855D571D778BAAA80A6DDDB165C0";
              gpgProgram = "/etc/profiles/per-user/aapham/bin/gpg";
            };
            enableSwitchboard = true;
            claudeAutoCompactWindow = 400000;
          };
          appl-nv = {
            user = "aapham";
            computerName = "G1WLYJLVP6";
            enableOpam = false;
            enableSbx = true;
            gitSigningKey = "AAA80A6DDDB165C0";
            claudeAutoCompactWindow = 400000;
            agentHistoryHosts = ["ubuntu-nv"];
          };
        };

      homeConfigurations =
        nixpkgs.lib.mapAttrs (
          configName: {
            user,
            system ? "x86_64-linux",
            gitSigningKey ? null,
            claudeAutoCompactWindow ? null,
            enableOpam ? false,
            rexServer ? false,
            rexSshGuard ? true,
            agentHistoryHosts ? [],
            forwardGpgAgent ? false,
          }:
            home-manager.lib.homeManagerConfiguration rec {
              pkgs = forPackages system;
              extraSpecialArgs = {inherit self inputs pkgs user enableOpam;};
              modules = [
                ./hm
                inputs.rex.homeManagerModules.default
                ({config, ...}: {
                  targets.genericLinux.enable = true;
                  programs.rex.enable = true;
                  services.rex.enable = rexServer;
                  programs.rex.sshGuard = rexSshGuard;
                  agentHistorySync.hosts = agentHistoryHosts;
                  git = nixpkgs.lib.optionalAttrs (gitSigningKey != null) {signingKey = gitSigningKey;};
                  gpg.forwardedAgentHome = nixpkgs.lib.mkIf forwardGpgAgent "${config.programs.gpg.homedir}/forwarded";
                  home = {
                    sessionPath = ["/nix/var/nix/profiles/default/bin"];
                    sessionVariables =
                      {
                        TERMINFO_DIRS = "${config.home.profileDirectory}/share/terminfo:/etc/terminfo:/lib/terminfo:/usr/share/terminfo";
                      }
                      // nixpkgs.lib.optionalAttrs (claudeAutoCompactWindow != null) {
                        CLAUDE_CODE_AUTO_COMPACT_WINDOW = claudeAutoCompactWindow;
                      };
                  };
                })
              ];
            }
        ) (
          nixpkgs.lib.genAttrs ["aarnphm" "ubuntu" "root"] (user: {inherit user;})
          // {
            ubuntu-nv = {
              user = "aapham";
              gitSigningKey = "AAA80A6DDDB165C0";
              claudeAutoCompactWindow = 324000;
              rexServer = true;
              rexSshGuard = false;
              forwardGpgAgent = true;
              agentHistoryHosts = ["."];
            };
          }
        );
    } (
      builtins.map (
        system: let
          pkgs = forPackages system;
          fhPackage = fh.packages.${system}.default;
          preCommit = git-hooks.lib.${system}.run {
            src = builtins.path {
              path = ./.;
              name = "source";
            };
            hooks = {
              alejandra.enable = true;
              statix.enable = true;
            };
          };
        in {
          formatter.${system} = pkgs.alejandra;

          apps.${system} =
            nixpkgs.lib.mapAttrs (name: drv: {
              type = "app";
              program = "${drv}${drv.passthru.exePath or "/bin/${name}"}";
              meta = {
                mainProgram = name;
                description = "tooling system, with ${name}";
              };
            }) {
              inherit (pkgs) lambda aws-credentials bootstrap;
              inherit (self.packages.${system}) switchboard;
            };

          packages.${system} = with pkgs; {
            inherit lambda aws-credentials gvim;
            inherit (inputs.switchboard.packages.${system}) switchboard;
            fh = fhPackage;
          };

          checks.${system} =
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
            // nixpkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
              switchboard-config =
                pkgs.runCommand "switchboard-config-test" {
                  nativeBuildInputs = [pkgs.python3 pkgs.coreutils];
                  SWITCHBOARD_TEST_BINARY = "${self.packages.${system}.switchboard}/bin/switchboard";
                } ''
                  export HOME="$TMPDIR"
                  python3 ${self}/tests/test_switchboard_config.py
                  touch "$out"
                '';
            };

          devShells.${system} = {
            default = pkgs.mkShell {
              inherit (preCommit) shellHook;
              buildInputs =
                preCommit.enabledPackages
                ++ [pkgs.python3];
            };
          };
        }
      ) ["x86_64-linux" "aarch64-linux" "aarch64-darwin"]
    );
}
