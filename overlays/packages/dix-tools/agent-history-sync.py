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
Agent memory goes both ways. A memory index (MEMORY.md) is merged by line on
the host, which keeps the copy it last received in
~/.local/state/agent-history-sync/memory, so an entry added, edited or deleted
on one side survives the other side's changes. An entry is identified by the
file it links to; if both sides edited it, the newer index wins. The merged
index then comes back here with the files it links to (newer file wins), unless
the index here changed during the run. This assumes one sending machine per host.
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
import json, os, re, sqlite3, sys
from pathlib import Path
home = Path.home()
payload = json.load(sys.stdin)
def key(line, field):
  try: return json.dumps(json.loads(line)[field], sort_keys=True) if field else line
  except Exception: return line
def link(line):
  m = re.match(r"\s*[-*] \[.*?\]\(([^)]+)\)", line)
  return m and m[1]
def entries(text):
  "Lines by (link target or text, occurrence)."
  out, seen = {}, {}
  for l in text.splitlines():
    k = link(l) or l
    seen[k] = seen.get(k, 0) + 1
    out[k, seen[k]] = l
  return out
def merge(base, sent, here, sent_newer):
  if here == base: return sent
  b, s, h = map(entries, (base, sent, here))
  out = {}
  for k, l in h.items():
    old, new = b.get(k), s.get(k)
    if new != old and (l == old or (new is not None and sent_newer)): l = new
    if l is not None: out[k] = l
  order, prev = list(out), None
  for k, l in s.items():
    if k not in h and l != b.get(k):
      out[k] = l
      order.insert(order.index(prev) + 1 if prev else 0, k)
    if k in out: prev = k
  return "".join(out[k] + "\n" for k in order)
def write(path, text):
  path.parent.mkdir(parents=True, exist_ok=True)
  tmp = path.with_name(f".{path.name}.sync")
  tmp.write_text(text, encoding="utf-8")
  os.replace(tmp, path)
back = {}
for project, mtime, sent in payload["memory"]:
  path = home/".claude/projects"/project/"memory/MEMORY.md"
  last = home/".local/state/agent-history-sync/memory"/f"{project}.md"
  base = last.read_text(encoding="utf-8") if last.exists() else ""
  if path.exists(): here, at = path.read_text(encoding="utf-8"), path.stat().st_mtime_ns
  else: here, at = "", 0
  text = merge(base, sent, here, mtime > at) if at else sent
  if text != here:
    write(path, text)
    os.utime(path, ns=(max(mtime, at),) * 2)
    print(f"{project}/MEMORY.md: merged, {len(here.splitlines())} -> {len(text.splitlines())} lines")
  if sent != base: write(last, sent)
  files = sorted({k for k in map(link, text.splitlines()) if k and (path.parent/k).is_file()})
  back[project] = [text, path.stat().st_mtime_ns, files]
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
print("memory " + json.dumps(back))
'''

def run(*cmd, **kw):
  return subprocess.run(cmd, check=True, text=True, capture_output=True, **kw).stdout.strip()

def ssh(host, script, **kw):
  return run(SSH, "-o", "BatchMode=yes", host, script, **kw)

def git(repo, *args, check=True):
  r = subprocess.run([GIT, "-C", str(repo), *args], text=True, capture_output=True, env={**os.environ, "GIT_SSH_COMMAND": SSH_CMD})
  if check and r.returncode: raise subprocess.CalledProcessError(r.returncode, ["git", *args], r.stdout, r.stderr)
  return r

def rsync(src, dst, *extra, **kw):
  "Transferred file names (directories excluded)."
  out = run(RSYNC, "-a", "--update", "--copy-dirlinks", "--exclude=.DS_Store", "--out-format=%n", *extra, "-e", SSH_CMD, src, dst, **kw)
  return [l for l in out.splitlines() if l and not l.endswith("/")]

def lines(path):
  return [l for l in path.read_text(errors="replace").splitlines() if l.strip()] if path.exists() else []

def claude_projects(host, local_tag, remote_tag, stage):
  """Stage symlinks named for the host so one rsync renames every project folder.
  Returns the transferred files and the memory indexes, which the host merges."""
  stage.mkdir(parents=True)
  root, memory = CLAUDE/"projects", []
  if not root.is_dir(): return [], memory
  for d in sorted(root.iterdir()):
    if d.is_dir() and (d.name == local_tag or d.name.startswith(local_tag + "-")):
      name = remote_tag + d.name[len(local_tag):]
      (stage/name).symlink_to(d)
      index = d/"memory/MEMORY.md"
      if index.is_file(): memory.append([name, index.stat().st_mtime_ns, index.read_text(encoding="utf-8")])
  return rsync(f"{stage}/", f"{host}:.claude/projects/", "--exclude=/*/memory/MEMORY.md"), memory

def memory_back(host, local_tag, remote_tag, sent, back):
  "Index lines and linked files written on the host. An index edited here during the run waits for the next one."
  out = []
  for name, (text, mtime, files) in back.items():
    mem = CLAUDE/"projects"/(local_tag + name[len(remote_tag):])/"memory"
    index = mem/"MEMORY.md"
    files = [f for f in files if not os.path.isabs(f) and ".." not in Path(f).parts and f != "MEMORY.md"]
    got = rsync(f"{host}:.claude/projects/{name}/memory/", f"{mem}/", "--files-from=-", input="".join(f + "\n" for f in files)) if files else []
    if got: out.append(f"{name}/memory: {len(got)} files from host")
    if text != sent[name] and index.read_text(encoding="utf-8") == sent[name]:
      tmp = index.with_name(".MEMORY.md.sync")
      tmp.write_text(text, encoding="utf-8")
      os.utime(tmp, ns=(mtime, mtime))
      os.replace(tmp, index)
      out.append(f"{name}/MEMORY.md: {len(sent[name].splitlines())} -> {len(text.splitlines())} lines from host")
  return out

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
  return rsync(f"{stage}/", f"{host}:.claude/jobs/", "--copy-links", "--chmod=F600,D700")

def history(host, remote_home):
  local_tag, remote_tag = str(HOME).replace("/", "-"), remote_home.replace("/", "-")
  with tempfile.TemporaryDirectory() as tmp:
    claude, memory = claude_projects(host, local_tag, remote_tag, Path(tmp)/"projects")
    claude += claude_jobs(host, local_tag, remote_tag, remote_home, Path(tmp)/"jobs")
  ssh(host, "mkdir -p .claude/file-history .claude/jobs .codex/sessions .codex/archived_sessions")
  if (CLAUDE/"file-history").is_dir(): claude += rsync(f"{CLAUDE}/file-history/", f"{host}:.claude/file-history/")
  codex = []
  for d in ("sessions", "archived_sessions"):
    if (CODEX/d).is_dir(): codex += rsync(f"{CODEX}/{d}/", f"{host}:.codex/{d}/")

  def rewrite(line):
    j = json.loads(line)
    p = j.get("project")
    if isinstance(p, str) and (p == str(HOME) or p.startswith(f"{HOME}/")): j["project"] = remote_home + p[len(str(HOME)):]
    return json.dumps(j, separators=(",", ":"), ensure_ascii=False)

  payload = {
    "homes": [str(HOME), remote_home],
    "memory": memory,
    "append": [
      [".claude/history.jsonl", None, [rewrite(l) for l in lines(CLAUDE/"history.jsonl")]],
      [".codex/history.jsonl", None, lines(CODEX/"history.jsonl")],
      [".codex/session_index.jsonl", "id", lines(CODEX/"session_index.jsonl")],
    ],
  }
  *report, back = ssh(host, f"python3 -c {shlex.quote(MERGE)}", input=json.dumps(payload)).splitlines()
  report += memory_back(host, local_tag, remote_tag, {name: sent for name, _, sent in memory}, json.loads(back.removeprefix("memory ")))
  return [f"claude {len(claude)} files, codex {len(codex)} files", *report]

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
