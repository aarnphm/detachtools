{lib}: {
  darwin = {
    appl-mbp16 = {
      user = "aarnphm";
      home = {pkgs, ...}: {
        git.rexSigningHosts.G1WLYJLVP6 = {
          host = "appl-nv";
          signingKey = "338680B12852855D571D778BAAA80A6DDDB165C0";
          gpgProgram = lib.getExe pkgs.gnupg;
        };
        switchboard.enable = true;
        home.sessionVariables.CLAUDE_CODE_AUTO_COMPACT_WINDOW = 400000;
      };
    };
    appl-nv = {
      user = "aapham";
      computerName = "G1WLYJLVP6";
      enableSbx = true;
      home = {
        opam.enable = false;
        git.signingKey = "AAA80A6DDDB165C0";
        switchboard.enable = true;
        home.sessionVariables.CLAUDE_CODE_AUTO_COMPACT_WINDOW = 400000;
        agentHistorySync.hosts = ["ubuntu-nv"];
      };
    };
  };
  home = {
    ubuntu-nv = {
      user = "aapham";
      home = {config, ...}: {
        git.signingKey = "AAA80A6DDDB165C0";
        switchboard.enable = true;
        home.sessionVariables.CLAUDE_CODE_AUTO_COMPACT_WINDOW = 400000;
        services.rex.enable = true;
        programs.rex.sshGuard = false;
        gpg.forwardedAgentHome = "${config.programs.gpg.homedir}/forwarded";
        agentHistorySync.hosts = ["."];
      };
    };
  };
}
