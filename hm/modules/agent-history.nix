{
  config,
  lib,
  pkgs,
  ...
}:
with lib; let
  cfg = config.agentHistorySync;
  logPath = "${config.home.homeDirectory}/Library/Logs/agent-history-sync.log";
  args = [(getExe pkgs.agent-history-sync)] ++ concatMap (r: ["--repo" r]) cfg.repos ++ cfg.hosts;
in {
  options.agentHistorySync = {
    hosts = mkOption {
      type = types.listOf types.str;
      default = [];
      description = "ssh hosts that receive this machine's Claude Code and Codex history and hold the repos' hub; \".\" = the hub is on this machine.";
    };
    repos = mkOption {
      type = types.listOf types.str;
      default = ["workspace/research"];
      description = "git repos (relative to $HOME, on main) synced both ways with every host.";
    };
    interval = mkOption {
      type = types.int;
      default = 900;
      description = "Seconds between syncs.";
    };
  };

  config = mkIf (cfg.hosts != []) (mkMerge [
    {home.packages = [pkgs.agent-history-sync];}
    (mkIf pkgs.stdenv.hostPlatform.isDarwin {
      launchd.agents.agent-history-sync = {
        enable = true;
        config = {
          ProgramArguments = args;
          StartInterval = cfg.interval;
          RunAtLoad = true;
          ProcessType = "Background";
          LowPriorityIO = true;
          Nice = 10;
          EnvironmentVariables.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
          StandardOutPath = logPath;
          StandardErrorPath = logPath;
        };
      };
    })
    (mkIf pkgs.stdenv.hostPlatform.isLinux {
      systemd.user.services.agent-history-sync = {
        Unit.Description = "Sync agent history and shared repos";
        Service = {
          Type = "oneshot";
          ExecStart = escapeShellArgs args;
          Environment = ["PATH=/usr/bin:/bin"];
          Nice = 10;
        };
      };
      systemd.user.timers.agent-history-sync = {
        Unit.Description = "Sync agent history and shared repos every ${toString cfg.interval}s";
        Timer = {
          OnBootSec = "2min";
          OnUnitActiveSec = "${toString cfg.interval}s";
          Persistent = true;
        };
        Install.WantedBy = ["timers.target"];
      };
    })
  ]);
}
