{inputs}: let
  inherit (inputs) self nixpkgs;
  inherit (nixpkgs) lib;
  systems = ["x86_64-linux" "aarch64-linux" "aarch64-darwin"];
  overlays =
    [
      inputs.neovim.overlays.default
      inputs.nix-darwin.overlays.default
    ]
    ++ import ../overlays {inherit self;};
  packageSets = lib.genAttrs systems (system:
    import nixpkgs {
      inherit system overlays;
      config = {
        allowUnfree = true;
        allowBroken = true;
        allowUnsupportedSystem = true;
      };
    });
  configurations = import ./configurations.nix {
    inherit inputs;
    pkgsFor = system: packageSets.${system};
    hosts = import ./hosts.nix {inherit lib;};
  };
  systemOutputs = lib.mapAttrs (_: pkgs: import ./per-system.nix {inherit inputs pkgs;}) packageSets;
in {
  inherit (configurations) darwinConfigurations homeConfigurations;
  overlays.default = lib.composeManyExtensions overlays;
  apps = lib.mapAttrs (_: outputs: outputs.apps) systemOutputs;
  packages = lib.mapAttrs (_: outputs: outputs.packages) systemOutputs;
  checks = lib.mapAttrs (_: outputs: outputs.checks) systemOutputs;
  devShells = lib.mapAttrs (_: outputs: outputs.devShells) systemOutputs;
  formatter = lib.mapAttrs (_: outputs: outputs.formatter) systemOutputs;
}
