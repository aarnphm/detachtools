#!/usr/bin/env -S @uv@ run --script --python @python3@
# /// script
# requires-python = ">=3.12"
# dependencies = []
# [tool.uv]
# exclude-newer = "2026-12-01T00:00:00Z"
# ///
"""Open an ssh ControlMaster socket for every multiplexed host in ~/.ssh/config.

usage: activate-box [-F CONFIG] [-t SECONDS] [--list | --status | --stop] [ALIAS...]

Targets are the literal Host aliases (no wildcards) whose `ssh -G` resolves
ControlMaster to anything but no; aliases with the same ControlPath count once.
With ALIAS arguments, only those.

Activation runs in two passes. First every inactive target is tried at once in
BatchMode (keys only, no prompts): key hosts come up, unreachable hosts are
reported and dropped; a host that closed the connection during the burst is
tried once more on its own. The password is asked once and answered through
SSH_ASKPASS to the first password prompt of each host; every other prompt (host
key, MFA code, device-code message) is shown on the terminal, one at a time.

The password goes to one host at a time until a host accepts it, so a typo
costs one attempt per host you confirm. A rejection asks again: retype to retry
that host, or press Enter to skip it and keep the password for the next. Once a
host accepts it, every remaining host gets it at once and each MFA push can be
approved in any order; a host that still rejects it is retried alone, in case
pushes are served one at a time. An empty password asks per host instead.
Ctrl-C skips the host in progress, or every host still connecting. Each socket
lives as long as the host's ControlPersist.
"""
import argparse, fcntl, getpass, glob, os, re, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

ASKPASS, MARK, SECRET, LOCK = "ACTIVATE_BOX_ASKPASS", "ACTIVATE_BOX_MARK", "ACTIVATE_BOX_SECRET", "ACTIVATE_BOX_LOCK"
PASSWORD_PROMPT = re.compile(r"password[^:\n]*:\s*$", re.I)
NEEDS_PROMPT = ("Permission denied", "Host key verification failed")
TRANSIENT = ("Connection closed", "Connection reset", "kex_exchange_identification")

@dataclass
class Target:
  alias: str
  user: str
  hostname: str
  controlpath: str
  state: str = ""
  detail: str = ""

@contextmanager
def tty_lock(path):
  if not path:
    yield
    return
  with open(path, "a") as f:
    fcntl.flock(f, fcntl.LOCK_EX)
    yield

def say(msg, lock=None):
  with tty_lock(lock): print(msg, file=sys.stderr, flush=True)

def askpass(prompt):
  mark, secretFile = os.environ.get(MARK), os.environ.get(SECRET)
  if mark and secretFile and PASSWORD_PROMPT.search(prompt) and not os.path.exists(mark):
    secret = Path(secretFile).read_text()
    if secret:
      Path(mark).touch()
      print(secret)
      return 0
  try:
    with tty_lock(os.environ.get(LOCK)):
      if re.search(r"\(yes/no", prompt):
        with open("/dev/tty", "w") as out, open("/dev/tty") as inp:
          out.write(prompt)
          out.flush()
          answer = inp.readline().rstrip("\n")
      else:
        answer = getpass.getpass(prompt)
    print(answer)
  except (OSError, EOFError, KeyboardInterrupt):
    return 1
  return 0

def config_aliases(path):
  aliases, seen = [], set()
  def read(p):
    p = Path(p).expanduser()
    if p in seen: return
    seen.add(p)
    try: lines = p.read_text().splitlines()
    except OSError: return
    for line in lines:
      m = re.match(r"\s*(host|include)\b\s*=?\s*(.*)", line.split("#", 1)[0], re.I)
      if not m: continue
      words = m[2].split()
      if m[1].lower() == "include":
        for w in words:
          w = os.path.expanduser(w)
          if not os.path.isabs(w): w = str(Path("~/.ssh").expanduser()/w)
          for f in sorted(glob.glob(w)): read(f)
      else:
        aliases.extend(w for w in words if not set(w) & set("*?!") and w not in aliases)
  read(path)
  return aliases

def resolve(base, alias):
  out = subprocess.run(base + ["-G", alias], stdin=subprocess.DEVNULL, capture_output=True, text=True)
  if out.returncode: return None
  opts = {}
  for line in out.stdout.splitlines():
    k, _, v = line.partition(" ")
    opts.setdefault(k, v)
  if opts.get("controlmaster", "false") == "false" or opts.get("controlpath", "none") == "none": return None
  return Target(alias, opts.get("user", ""), opts.get("hostname", alias), opts["controlpath"])

def targets(base, cfg, names):
  names = names or config_aliases(cfg or "~/.ssh/config")
  with ThreadPoolExecutor(16) as pool: found = list(pool.map(lambda a: resolve(base, a), names))
  out, paths = [], set()
  for t in found:
    if t and t.controlpath not in paths:
      paths.add(t.controlpath)
      out.append(t)
  return out

def active(base, t):
  return subprocess.run(base + ["-O", "check", t.alias], stdin=subprocess.DEVNULL, capture_output=True).returncode == 0

def last_line(text):
  lines = [l for l in text.splitlines() if l.strip() and not l.startswith("Warning: Permanently added")]
  return lines[-1].strip() if lines else ""

def run_ssh(base, t, opts, errPath, env=None):
  # stderr goes to a file: a persisting master keeps the descriptor open, so a pipe would never close
  with open(errPath, "w") as err:
    rc = subprocess.run(base + ["-T"] + opts + [t.alias, "true"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err, env=env).returncode
  return rc, Path(errPath).read_text(errors="replace")

def try_keys(base, t, tmp, timeout):
  rc, err = run_ssh(base, t, ["-o", "BatchMode=yes", "-o", f"ConnectTimeout={timeout}"], tmp/f"{t.alias}.keys")
  if rc == 0: t.state, t.detail = "key", ""
  elif any(s in err for s in NEEDS_PROMPT): t.state, t.detail = "prompt", ""
  else: t.state, t.detail = "unreachable", last_line(err)

def tty_ok():
  try:
    with open("/dev/tty"): return True
  except OSError: return False

def ask_secret(prompt):
  try: return getpass.getpass(prompt)
  except (EOFError, KeyboardInterrupt):
    print(file=sys.stderr)
    return ""

def try_password(base, t, tmp, timeout, secretFile, self, lock):
  mark = tmp/f"{t.alias}.used"
  mark.unlink(missing_ok=True)
  env = dict(os.environ, SSH_ASKPASS=self, SSH_ASKPASS_REQUIRE="force", **{ASKPASS: "1", MARK: str(mark), SECRET: str(secretFile), LOCK: str(lock)})
  opts = ["-o", "BatchMode=no", "-o", "NumberOfPasswordPrompts=1", "-o", f"ConnectTimeout={timeout}"]
  try: rc, err = run_ssh(base, t, opts, tmp/f"{t.alias}.password", env)
  except KeyboardInterrupt:
    print(file=sys.stderr)
    t.state, t.detail = "skipped", ""
    return False
  if rc == 0:
    t.state, t.detail = "prompted", ""
    return False
  t.state, t.detail = "failed", last_line(err)
  return mark.exists() and "Permission denied" in err

def outcome(t):
  return f"{t.alias}: up" if t.state == "prompted" else f"{t.alias}: {t.state}{': ' + t.detail if t.detail else ''}"

def fan_out(ts, attempt, lock):
  rejected = []
  try:
    with ThreadPoolExecutor(len(ts)) as pool:
      futures = {pool.submit(attempt, t): t for t in ts}
      for f in as_completed(futures):
        t = futures[f]
        if f.result(): rejected.append(t)
        say(outcome(t), lock)
  except KeyboardInterrupt:
    print(file=sys.stderr)
    for t in ts:
      if t.state != "prompted": t.state, t.detail = "skipped", ""
    return []
  return rejected

def unlock(base, prompt, tmp, timeout):
  secretFile, lock = tmp/"secret", tmp/"tty.lock"
  secretFile.touch(mode=0o600)
  self = os.path.abspath(sys.argv[0])
  attempt = lambda t: try_password(base, t, tmp, timeout, secretFile, self, lock)
  names = " ".join(t.alias for t in prompt)
  secretFile.write_text(ask_secret(f"password for {names} (empty: ask per host): "))
  queue, confirmed = list(prompt), False
  while queue and not confirmed:
    t = queue.pop(0)
    say(f"{t.alias}: {t.user}@{t.hostname} (approve the MFA push if one comes; Ctrl-C skips)")
    rejected = attempt(t)
    if rejected:
      secret = ask_secret(f"{t.alias} rejected the password (typo, no account there, or MFA not approved); retype to retry {t.alias}, empty to skip it: ")
      if secret:
        secretFile.write_text(secret)
        queue.insert(0, t)
        continue
    say(outcome(t))
    confirmed = t.state == "prompted" and bool(secretFile.read_text())
  if not queue: return
  say(f"password accepted; trying {len(queue)} host(s) at once: {' '.join(t.alias for t in queue)} (approve each MFA push; Ctrl-C skips them all)")
  for t in fan_out(queue, attempt, lock):
    say(f"{t.alias}: retrying alone (approve the MFA push if one comes; Ctrl-C skips)")
    attempt(t)
    say(outcome(t))

def activate(base, ts, timeout):
  for t in ts:
    if active(base, t): t.state = "already"
  pending = [t for t in ts if not t.state]
  tmp = Path(tempfile.mkdtemp(prefix="activate-box-", dir=os.environ.get("XDG_RUNTIME_DIR")))
  try:
    if pending:
      say(f"keys: trying {len(pending)} host(s) at once")
      with ThreadPoolExecutor(16) as pool: list(pool.map(lambda t: try_keys(base, t, tmp, timeout), pending))
      for t in pending:
        if t.state == "unreachable" and any(s in t.detail for s in TRANSIENT): try_keys(base, t, tmp, timeout)
    prompt = [t for t in pending if t.state == "prompt"]
    if prompt and not tty_ok():
      for t in prompt: t.state, t.detail = "needs-tty", "no terminal for the password"
    elif prompt:
      unlock(base, prompt, tmp, timeout)
  finally:
    shutil.rmtree(tmp, ignore_errors=True)

def report(ts):
  w = max((len(t.alias) for t in ts), default=0)
  for t in ts: print(f"{t.alias:<{w}}  {t.state:<11}  {t.detail or t.user + '@' + t.hostname}")

def main():
  if os.environ.get(ASKPASS): return askpass(sys.argv[1] if len(sys.argv) > 1 else "")
  ap = argparse.ArgumentParser(prog="activate-box", description=__doc__.split("\n\n")[0])
  ap.add_argument("aliases", nargs="*", metavar="ALIAS")
  ap.add_argument("-F", dest="config", help="ssh config file (default ~/.ssh/config)")
  ap.add_argument("-t", "--timeout", type=int, default=8, help="ConnectTimeout in seconds (default 8)")
  mode = ap.add_mutually_exclusive_group()
  mode.add_argument("--list", action="store_true", help="print the target aliases")
  mode.add_argument("--status", action="store_true", help="show which sockets are up")
  mode.add_argument("--stop", action="store_true", help="close the sockets that are up")
  a = ap.parse_args()
  base = ["ssh"] + (["-F", a.config] if a.config else [])
  ts = targets(base, a.config, a.aliases)
  if a.list:
    print("\n".join(t.alias for t in ts))
    return 0
  if a.status or a.stop:
    with ThreadPoolExecutor(16) as pool: up = list(pool.map(lambda t: active(base, t), ts))
    for t, u in zip(ts, up):
      t.state = "active" if u else "-"
      if u and a.stop:
        subprocess.run(base + ["-O", "exit", t.alias], stdin=subprocess.DEVNULL, capture_output=True)
        t.state = "stopped"
    report(ts)
    return 0
  activate(base, ts, a.timeout)
  report(ts)
  return 0 if all(t.state in ("already", "key", "prompted") for t in ts) else 1

if __name__ == "__main__":
  sys.exit(main())
