{self}: final: prev: let
  lambdaVersion = let
    envVersion = builtins.getEnv "LAMBDA_VERSION";
  in
    if envVersion != ""
    then envVersion
    else prev.flakeVersion;
in {
  inherit (prev.callPackage ./packages/dix-tools {}) activate-box agent-history-sync bootstrap gvim worktree-manager unicopy pinentry-touchid ubuntu-nvidia aws-credentials git-forest nebius;
  zsh-dix = prev.callPackage ./packages/zsh-dix {};
  bash-dix = prev.callPackage ./packages/bash-dix {};
  lambda = prev.callPackage ./packages/lambda {version = lambdaVersion;};
}
