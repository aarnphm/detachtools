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
            gitSigningKey ? null,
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
                      git = nixpkgs.lib.optionalAttrs (gitSigningKey != null) {signingKey = gitSigningKey;};
                      agentHistorySync.hosts = agentHistoryHosts;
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
            claudeAutoCompactWindow = 256000;
          };
          appl-nv = {
            user = "aapham";
            computerName = "G1WLYJLVP6";
            enableOpam = false;
            enableSbx = true;
            gitSigningKey = "AAA80A6DDDB165C0";
            claudeAutoCompactWindow = 324000;
            agentHistoryHosts = ["ubuntu-nv"];
          };
          bentoml.user = "aarnphm";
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
          nixpkgs.lib.genAttrs ["aarnphm" "paperspace" "ubuntu" "root"] (user: {inherit user;})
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
          mkApp = {
            drv,
            name ? drv.pname or drv.name,
            exePath ? drv.passthru.exePath or "/bin/${name}",
          }: {
            type = "app";
            program = "${drv}${exePath}";
          };
        in {
          formatter.${system} = pkgs.alejandra;

          apps.${system} = builtins.listToAttrs (
            builtins.map (
              name: {
                inherit name;
                value =
                  mkApp {drv = pkgs.${name};}
                  // {
                    meta = {
                      mainProgram = name;
                      description = "tooling system, with ${name}";
                    };
                  };
              }
            ) [
              "lambda"
              "aws-credentials"
              "bootstrap"
            ]
          );

          packages.${system} = with pkgs; {
            inherit lambda aws-credentials gvim;
            fh = fhPackage;
          };

          checks.${system} = {
            pre-commit-check = git-hooks.lib.${system}.run {
              src = builtins.path {
                path = ./.;
                name = "source";
              };
              hooks = {
                alejandra.enable = true;
                statix.enable = true;
              };
            };
          };

          devShells.${system} = {
            default = pkgs.mkShell {
              inherit (self.checks.${system}.pre-commit-check) shellHook;
              buildInputs =
                self.checks.${system}.pre-commit-check.enabledPackages
                ++ [pkgs.python3];
            };
          };
        }
      ) ["x86_64-linux" "aarch64-linux" "aarch64-darwin"]
    );
}
