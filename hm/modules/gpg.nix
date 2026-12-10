{
  config,
  lib,
  pkgs,
  ...
}:
with lib; let
  forwardedAgentHome = config.gpg.forwardedAgentHome;
  pinentryPackage = pkgs.writeShellScriptBin "pinentry-meta" ''
    exec ${pkgs.bash}/bin/bash ${./gpg-pinentry.sh} ${
      lib.getExe (
        if pkgs.stdenv.hostPlatform.isLinux
        then pkgs.pinentry-all
        else pkgs.pinentry-touchid
      )
    } ${lib.getExe pkgs.pinentry-curses} "$@"
  '';
  gpgAgentConfig = ''
    default-cache-ttl 600
    max-cache-ttl 7200
    default-cache-ttl-ssh 86400
    max-cache-ttl-ssh 604800
    allow-loopback-pinentry
    pinentry-program ${lib.getExe pinentryPackage}
  '';
in {
  options.gpg = {
    enable = mkOption {
      type = types.bool;
      default = false;
      description = mdDoc ''gpg home configuration'';
    };
    forwardedAgentHome = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = mdDoc ''Separate GPG home for a forwarded agent, preferred for Git signing when reachable'';
    };
  };

  config = mkIf config.gpg.enable {
    programs.gpg = {
      enable = true;
      settings = {
        auto-key-retrieve = true;
        no-emit-version = true;
        no-comments = false;
        keyserver = "hkps://keys.openpgp.org";
      };
      scdaemonSettings = {
        log-file = "/tmp/${config.home.username}_scdaemon.log";
        disable-ccid = true;
      };
    };
    home.file =
      {
        ".gnupg/gpg-agent.conf" = mkIf pkgs.stdenv.hostPlatform.isDarwin {
          text = gpgAgentConfig;
        };
      }
      // lib.optionalAttrs (forwardedAgentHome != null) {
        "${forwardedAgentHome}/gpg.conf".text = ''
          no-autostart
          no-default-keyring
          keyring ${config.programs.gpg.homedir}/pubring.kbx
        '';
      };
    home.activation.gpgForwardedAgentHome = mkIf (forwardedAgentHome != null) (lib.hm.dag.entryBetween ["linkGeneration"] ["writeBoundary"] ''
      run mkdir -p ${lib.escapeShellArg forwardedAgentHome}
      run chmod 700 ${lib.escapeShellArg forwardedAgentHome}
    '');
    systemd.user.services.gpg-forwarded-socketdir = mkIf (pkgs.stdenv.hostPlatform.isLinux && forwardedAgentHome != null) {
      Unit.Description = "Prepare the forwarded GPG agent socket directory";
      Service = {
        Type = "oneshot";
        ExecStart = "${config.programs.gpg.package}/bin/gpgconf --homedir ${lib.escapeShellArg forwardedAgentHome} --create-socketdir";
        RemainAfterExit = true;
      };
      Install.WantedBy = ["default.target"];
    };
    services.gpg-agent = {
      enable = pkgs.stdenv.hostPlatform.isLinux;
      pinentry.package =
        if pkgs.stdenv.hostPlatform.isLinux && forwardedAgentHome != null
        then pkgs.pinentry-curses
        else pinentryPackage;
      defaultCacheTtl = 600;
      maxCacheTtl = 7200;
      defaultCacheTtlSsh = 86400;
      maxCacheTtlSsh = 604800;
      extraConfig = ''
        allow-loopback-pinentry
      '';
    };
  };
}
