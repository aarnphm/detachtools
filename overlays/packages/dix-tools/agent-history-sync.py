#!/usr/bin/env -S @uv@ run --script --python @python3@
# /// script
# requires-python = ">=3.12"
# dependencies = []
# [tool.uv]
# exclude-newer = "2026-12-01T00:00:00Z"
# ///
"""Share Claude Code and Codex history, and git notebooks, with remote hosts.

usage: agent-history-sync [--repo PATH]... HOST...

HOST is an ssh host, or "." for this machine (repos only, no history).

History goes one way, additively: rsync --update never replaces a file that is
newer on the host and never deletes. Claude project folders are renamed for the
host's home (-Users-aapham-workspace -> -home-aapham-workspace) so `claude
--resume` finds them, along with each project's agent memory; history.jsonl
lines the host lacks are appended, with Claude's project paths rewritten.
Codex rollouts the host has not indexed reset its backfill_state, so Codex
indexes them on its next start; their cwd is rewritten to the host's home so `codex resume` lists
them by project (the rollouts keep this machine's paths).

Each --repo (path relative to $HOME, on main) syncs both ways through a bare
hub on HOST at ~/.local/share/agent-sync/<name>.git: fetch the hub's main,
merge it here (fast-forward, else a merge commit; a conflict aborts and is
reported), push main to the hub. Every machine runs the same loop against the
same hub, so commits on any side reach the others within one interval.
Uncommitted work is never touched. A missing hub is created from this checkout;
a missing checkout is cloned from the hub.
"""
import argparse, json, os, shlex, subprocess, sys, tempfile
from pathlib import Path

RSYNC, GIT = "@rsync@", "@git@"
SSH = os.environ.get("AGENT_HISTORY_SSH", "ssh")
SSH_CMD = f"{SSH} -o BatchMode=yes"
HOME = Path.home()
CLAUDE, CODEX = HOME/".claude", HOME/".codex"

MERGE = r'''
import json, sqlite3, sys
from pathlib import Path
home = Path.home()
payload = json.load(sys.stdin)
def key(line, field):
  try: return json.dumps(json.loads(line)[field], sort_keys=True) if field else line
  except Exception: return line
for rel, field, lines in payload["append"]:
  path = home/rel
  have = {key(l, field) for l in path.read_text(errors="replace").splitlines()} if path.exists() else set()
  new = []
  for l in lines:
    k = key(l, field)
    if k not in have: have.add(k); new.append(l)
  if new:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a") as f: f.write("".join(l + "\n" for l in new))
    print(f"{rel}: +{len(new)}")
db = home/".codex/state_5.sqlite"
if db.exists():
  c = sqlite3.connect(db, timeout=30)
  known = {r[0] for r in c.execute("select rollout_path from threads")}
  rollouts = {str(p) for d in ("sessions", "archived_sessions") for p in (home/".codex"/d).rglob("rollout-*.jsonl*")}
  if rollouts - known:
    c.execute("update backfill_state set status='pending'")
    c.commit()
    print(f"codex: {len(rollouts - known)} rollouts not indexed, backfill reset")
  src, dst = payload["homes"]
  n = c.execute("update threads set cwd = ? || substr(cwd, ?) where cwd = ? or cwd like ? || '/%'", (dst, len(src) + 1, src, src)).rowcount
  c.commit()
  if n: print(f"codex: {n} thread cwds moved to {dst}")
'''

def run(*cmd, **kw):
  return subprocess.run(cmd, check=True, text=True, capture_output=True, **kw).stdout.strip()

def ssh(host, script, **kw):
  return run(SSH, "-o", "BatchMode=yes", host, script, **kw)

def git(repo, *args, check=True):
  r = subprocess.run([GIT, "-C", str(repo), *args], text=True, capture_output=True, env={**os.environ, "GIT_SSH_COMMAND": SSH_CMD})
  if check and r.returncode: raise subprocess.CalledProcessError(r.returncode, ["git", *args], r.stdout, r.stderr)
  return r

def rsync(src, host, dst, *extra):
  "Transferred file names (directories excluded)."
  out = run(RSYNC, "-a", "--update", "--copy-dirlinks", "--exclude=.DS_Store", "--out-format=%n", *extra, "-e", SSH_CMD, src, f"{host}:{dst}")
  return [l for l in out.splitlines() if l and not l.endswith("/")]

def lines(path):
  return [l for l in path.read_text(errors="replace").splitlines() if l.strip()] if path.exists() else []

def claude_projects(host, local_tag, remote_tag, stage):
  "Stage symlinks named for the host so one rsync renames every project folder."
  stage.mkdir(parents=True)
  root = CLAUDE/"projects"
  if not root.is_dir(): return []
  for d in sorted(root.iterdir()):
    if d.is_dir() and (d.name == local_tag or d.name.startswith(local_tag + "-")):
      (stage/(remote_tag + d.name[len(local_tag):])).symlink_to(d)
  return rsync(f"{stage}/", host, ".claude/projects/")

def claude_jobs(host, local_tag, remote_tag, remote_home, stage):
  """Finished background jobs, for `claude agents`: state.json with this machine's paths moved to
  the host's (mtime kept, so --update still sees later changes here), the timeline and recap
  trigger. tmp/ (scratch) and adopt.json (shells to re-adopt on respawn) stay here."""
  root = CLAUDE/"jobs"
  if not root.is_dir(): return []
  for j in sorted(root.iterdir()):
    state = j/"state.json"
    if not state.is_file(): continue
    try: d = json.loads(state.read_text())
    except ValueError: continue
    if d.get("state") != "done" or d.get("tempo") != "idle": continue
    out = stage/j.name
    out.mkdir(parents=True)
    text = state.read_text().replace(local_tag, remote_tag).replace(f"{HOME}/", f"{remote_home}/").replace(f'"{HOME}"', f'"{remote_home}"')
    (out/"state.json").write_text(text)
    st = state.stat()
    os.utime(out/"state.json", (st.st_atime, st.st_mtime))
    for name in ("timeline.jsonl", "recap.trigger"):
      if (j/name).is_file(): (out/name).symlink_to(j/name)
  return rsync(f"{stage}/", host, ".claude/jobs/", "--copy-links", "--chmod=F600,D700")

def history(host, remote_home):
  local_tag, remote_tag = str(HOME).replace("/", "-"), remote_home.replace("/", "-")
  with tempfile.TemporaryDirectory() as tmp:
    claude = claude_projects(host, local_tag, remote_tag, Path(tmp)/"projects")
    claude += claude_jobs(host, local_tag, remote_tag, remote_home, Path(tmp)/"jobs")
  ssh(host, "mkdir -p .claude/file-history .claude/jobs .codex/sessions .codex/archived_sessions")
  if (CLAUDE/"file-history").is_dir(): claude += rsync(f"{CLAUDE}/file-history/", host, ".claude/file-history/")
  codex = []
  for d in ("sessions", "archived_sessions"):
    if (CODEX/d).is_dir(): codex += rsync(f"{CODEX}/{d}/", host, f".codex/{d}/")

  def rewrite(line):
    j = json.loads(line)
    p = j.get("project")
    if isinstance(p, str) and (p == str(HOME) or p.startswith(f"{HOME}/")): j["project"] = remote_home + p[len(str(HOME)):]
    return json.dumps(j, separators=(",", ":"), ensure_ascii=False)

  payload = {
    "homes": [str(HOME), remote_home],
    "append": [
      [".claude/history.jsonl", None, [rewrite(l) for l in lines(CLAUDE/"history.jsonl")]],
      [".codex/history.jsonl", None, lines(CODEX/"history.jsonl")],
      [".codex/session_index.jsonl", "id", lines(CODEX/"session_index.jsonl")],
    ],
  }
  report = ssh(host, f"python3 -c {shlex.quote(MERGE)}", input=json.dumps(payload))
  return [f"claude {len(claude)} files, codex {len(codex)} files", *report.splitlines()]

def hub_url(host, name):
  path = f".local/share/agent-sync/{name}.git"
  return (str(HOME/path) if host == "." else f"{host}:{path}"), path

def repo(host, rel):
  local, name = HOME/rel, Path(rel).name
  url, path = hub_url(host, name)
  sh = (lambda cmd: run("sh", "-c", cmd)) if host == "." else (lambda cmd: ssh(host, cmd))
  q = shlex.quote(path)
  if not (local/".git").exists():
    if sh(f"test -d {q} && echo yes || echo no") == "no": return [f"{rel}: no checkout and no hub, skipped"]
    local.parent.mkdir(parents=True, exist_ok=True)
    run(GIT, "clone", "-q", "-o", "hub", url, str(local), env={**os.environ, "GIT_SSH_COMMAND": SSH_CMD})
    return [f"{rel}: cloned from hub"]
  if git(local, "branch", "--show-current").stdout.strip() != "main": return [f"{rel}: skipped, not on main"]
  if git(local, "remote", "get-url", "hub", check=False).returncode: git(local, "remote", "add", "hub", url)
  else: git(local, "remote", "set-url", "hub", url)
  if sh(f"test -d {q} && echo yes || echo no") == "no":
    sh(f"mkdir -p {q} && git init -q --bare -b main {q}")
    git(local, "push", "-q", "hub", "main:main")
    return [f"{rel}: hub created"]
  git(local, "fetch", "-q", "hub", "+main:refs/remotes/hub/main")
  out = []
  if git(local, "merge-base", "--is-ancestor", "hub/main", "main", check=False).returncode:
    if git(local, "merge", "-q", "--ff-only", "hub/main", check=False).returncode:
      m = git(local, "-c", "commit.gpgsign=false", "merge", "-q", "--no-edit", "-m", f"merge hub {name} main", "hub/main", check=False)
      if m.returncode:
        git(local, "merge", "--abort", check=False)
        return [f"{rel}: merge from hub failed, left as is: {(m.stderr or m.stdout).strip().splitlines()[-1:]}"]
      out.append(f"{rel}: merged hub")
    else: out.append(f"{rel}: fast-forwarded")
  if git(local, "rev-parse", "main").stdout != git(local, "rev-parse", "hub/main").stdout:
    p = git(local, "push", "-q", "hub", "main:main", check=False)
    out.append(f"{rel}: pushed" if not p.returncode else f"{rel}: push rejected, retry next run: {p.stderr.strip().splitlines()[-1:]}")
  return out or [f"{rel}: up to date"]

def main():
  ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
  ap.add_argument("--repo", action="append", default=[], help="git repo relative to $HOME, synced both ways")
  ap.add_argument("hosts", nargs="+")
  a = ap.parse_args()
  failed = False
  for h in a.hosts:
    try:
      report = [] if h == "." else history(h, ssh(h, 'printf %s "$HOME"'))
      for r in a.repo: report += repo(h, r)
      print(f"{h}:", *report, sep="\n  ", flush=True)
    except subprocess.CalledProcessError as e:
      failed = True
      print(f"{h}: failed: {' '.join(map(str, e.cmd[:4]))} exit {e.returncode}\n{e.stderr or ''}", file=sys.stderr)
  sys.exit(failed)

if __name__ == "__main__": main()
