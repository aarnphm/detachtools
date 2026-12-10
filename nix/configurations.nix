{
  inputs,
  hosts,
  pkgsFor,
}: let
  inherit (inputs.nixpkgs) lib;
  homeDefaults = {
    switchboard.githubAccount = lib.mkDefault "aarnphm";
  };

  mkDarwin = configName: {
    user,
    computerName ? configName,
    hostName ? computerName,
    dns ? [],
    enableSbx ? false,
    home ? {},
  }:
    inputs.nix-darwin.lib.darwinSystem rec {
      system = "aarch64-darwin";
      pkgs = pkgsFor system;
      specialArgs = {inherit inputs pkgs user computerName hostName dns enableSbx;};
      modules = [
        inputs.home-manager.darwinModules.home-manager
        {
          home-manager = {
            useGlobalPkgs = true;
            useUserPackages = true;
            users.${user}.imports = [../hm homeDefaults home];
            backupFileExtension = "backup-from-hm";
            extraSpecialArgs = {inherit inputs user;};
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
            extraEnv.HOMEBREW_NO_ANALYTICS = "1";
          };
        }
        ../darwin
      ];
    };

  mkHome = _: {
    user,
    system ? "x86_64-linux",
    home ? {},
  }:
    inputs.home-manager.lib.homeManagerConfiguration {
      pkgs = pkgsFor system;
      extraSpecialArgs = {inherit inputs user;};
      modules = [
        ../hm
        inputs.rex.homeManagerModules.default
        homeDefaults
        ({config, ...}: {
          targets.genericLinux.enable = true;
          programs.rex = {
            enable = true;
            sshGuard = lib.mkDefault true;
          };
          services.rex.enable = lib.mkDefault false;
          home = {
            sessionPath = ["/nix/var/nix/profiles/default/bin"];
            sessionVariables.TERMINFO_DIRS = "${config.home.profileDirectory}/share/terminfo:/etc/terminfo:/lib/terminfo:/usr/share/terminfo";
          };
        })
        home
      ];
    };
in {
  darwinConfigurations = lib.mapAttrs mkDarwin hosts.darwin;
  homeConfigurations = lib.mapAttrs mkHome hosts.home;
}
