import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "hm/modules/git-sign.sh"


class GitSigningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.directory = tempfile.TemporaryDirectory()
        cls.root = Path(cls.directory.name)
        cls.gpg = shutil.which("gpg")
        cls.bash = shutil.which("bash")
        cls.jq = shutil.which("jq")
        assert cls.gpg and cls.bash and cls.jq
        cls.gui = cls.root / "pinentry-gui"
        cls.gui.write_text(f"#!{sys.executable}\n" + '''
import sys
print('OK', flush=True)
for line in sys.stdin:
    if line.strip() == 'GETPIN':
        print('D fixture-passphrase', flush=True)
    print('OK', flush=True)
''')
        cls.gui.chmod(0o700)
        curses = cls.root / "pinentry-curses"
        curses.write_text("#!/bin/sh\nexit 1\n")
        curses.chmod(0o700)
        pinentry = cls.root / "pinentry"
        pinentry.write_text("#!/bin/sh\nexec " + shlex.join([
            cls.bash, str(SCRIPT.with_name("gpg-pinentry.sh")), str(cls.gui), str(curses),
        ]) + ' "$@"\n')
        pinentry.chmod(0o700)
        cls.homes = {name: cls.root / name for name in ("local", "work")}
        cls.fingerprints: dict[str, str] = {}
        for name, home in cls.homes.items():
            home.mkdir(mode=0o700)
            (home / "gpg-agent.conf").write_text(f"pinentry-program {pinentry}\n")
            cls.run_gpg(home, "--batch", "--pinentry-mode", "loopback", "--passphrase",
                        "fixture-passphrase" if name == "work" else "",
                        "--quick-generate-key", f"{name}@fixture.invalid", "ed25519", "sign", "0")
            keys = cls.run_gpg(home, "--with-colons", "--list-keys").stdout.decode()
            cls.fingerprints[name] = next(line.split(":")[9] for line in keys.splitlines()
                                          if line.startswith("fpr:"))
        public_key = cls.run_gpg(cls.homes["work"], "--export").stdout
        cls.run_gpg(cls.homes["local"], "--import", input=public_key)

    @classmethod
    def tearDownClass(cls) -> None:
        for home in cls.homes.values():
            subprocess.run([str(Path(cls.gpg).with_name("gpgconf")), "--homedir", str(home),
                            "--kill", "all"], capture_output=True, check=False)
        cls.directory.cleanup()

    @classmethod
    def run_gpg(cls, home: Path, *args: str, input: bytes | None = None) -> subprocess.CompletedProcess[bytes]:
        return subprocess.run([cls.gpg, "--homedir", str(home), *args], input=input,
                              capture_output=True, check=True)

    def setUp(self) -> None:
        self.case = tempfile.TemporaryDirectory(dir=self.root)
        self.addCleanup(self.case.cleanup)
        self.path = Path(self.case.name)
        self.repo = self.path / "repo"
        self.repo.mkdir()
        self.state = self.path / "rex.json"
        self.ssh_log = self.path / "ssh.jsonl"
        self.env = dict(os.environ)
        self.env.pop("GPG_SIGNING_HOST", None)
        self.env.update(REX_BLOCK="block:fixture", REX_SERVER="unix:///fixture/socket",
                        REX_TEST_STATE=str(self.state), SSH_TEST_LOG=str(self.ssh_log),
                        GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        subprocess.run([str(Path(self.gpg).with_name("gpgconf")), "--homedir",
                        str(self.homes["work"]), "--kill", "gpg-agent"], check=True)
        self.set_owner("work-client")
        self.rex = self.executable("rex", """#!/usr/bin/env python3
import json, os, sys
state = json.load(open(os.environ['REX_TEST_STATE']))
if state.get('failed'):
    sys.exit(1)
print(json.dumps(state['blocks' if 'block' in sys.argv else 'clients']))
""")
        # Only Rex metadata and the SSH transport are fixtures. Git and both GPG agents are real.
        self.ssh = self.executable("ssh", """#!/usr/bin/env python3
import json, os, subprocess, sys
with open(os.environ['SSH_TEST_LOG'], 'a') as log:
    log.write(json.dumps(sys.argv[1:]) + '\\n')
if os.environ.get('SSH_TEST_FAIL'):
    sys.exit(255)
remote_env = dict(os.environ, SSH_CONNECTION='fixture-ssh')
sys.exit(subprocess.run(['sh', '-c', sys.argv[-1]], env=remote_env).returncode)
""")
        self.local_gpg = self.executable("gpg-local", "#!/bin/sh\nexec " + shlex.join(
            [self.gpg, "--homedir", str(self.homes["local"])]) + ' "$@"\n')
        self.remote_gpg = self.executable("work's gpg", "#!/bin/sh\nexec " + shlex.join(
            [self.gpg, "--homedir", str(self.homes["work"])]) + ' "$@"\n')
        self.signer = self.executable("signer", "#!/bin/sh\nexec " + shlex.join([
            self.bash, str(SCRIPT), str(self.local_gpg), "local@fixture.invalid", str(self.rex),
            str(self.ssh), self.jq, json.dumps({"work-client": {
                "host": "work-host", "signingKey": self.fingerprints["work"],
                "gpgProgram": str(self.remote_gpg),
            }}),
        ]) + ' "$@"\n')
        self.git("init", "-q")
        for key, value in {"user.name": "Fixture", "user.email": "local@fixture.invalid",
                           "user.signingkey": "local@fixture.invalid", "gpg.format": "openpgp",
                           "gpg.openpgp.program": str(self.signer)}.items():
            self.git("config", key, value)

    def executable(self, name: str, body: str) -> Path:
        path = self.path / name
        path.write_text(body.replace("#!/usr/bin/env python3\n", f"#!{sys.executable}\n", 1))
        path.chmod(0o700)
        return path

    def set_owner(self, label: str, *, connected: bool = True, owned: bool = True) -> None:
        self.state.write_text(json.dumps({
            "blocks": {"blocks": [{"block_id": "block:fixture",
                                    "owner": "client:fixture" if owned else None}]},
            "clients": {"clients": [{"client_id": "client:fixture",
                                      "connection_state": "connected" if connected else "disconnected",
                                      "info": {"kind": "app", "label": label}}]},
        }))

    def git(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(["git", *args], cwd=self.repo, env=self.env, text=True,
                                capture_output=True, check=False)
        if check and result.returncode:
            self.fail(f"git {shlex.join(args)} failed:\n{result.stderr}")
        return result

    def commit(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        return self.git("commit", "--allow-empty", "-S", "-m", "signed fixture", *args, check=check)

    def assert_signature(self, name: str) -> None:
        self.git("verify-commit", "HEAD")
        self.assertEqual(self.git("log", "-1", "--format=%GF").stdout.strip(), self.fingerprints[name])

    def assert_no_commit(self) -> None:
        self.assertNotEqual(self.git("rev-parse", "--verify", "HEAD", check=False).returncode, 0)

    def test_work_owner_signs_commit_and_tag_with_work_key(self) -> None:
        self.commit()
        self.assert_signature("work")
        self.git("tag", "-s", "-m", "signed tag", "fixture")
        verified = self.git("verify-tag", "--raw", "fixture")
        self.assertIn(f"[GNUPG:] VALIDSIG {self.fingerprints['work']} ", verified.stderr)
        calls = [json.loads(line) for line in self.ssh_log.read_text().splitlines()]
        self.assertEqual(len(calls), 2)
        for call in calls:
            self.assertIn("StrictHostKeyChecking=yes", call)
            self.assertIn("ForwardAgent=no", call)
            self.assertIn("ClearAllForwardings=yes", call)
            self.assertEqual(call[-2], "work-host")

    def test_home_owner_keeps_home_key(self) -> None:
        self.set_owner("home-client")
        self.commit()
        self.assert_signature("local")
        self.assertFalse(self.ssh_log.exists())

    def test_marker_overrides_existing_ssh_agent_without_restart(self) -> None:
        env = dict(self.env, SSH_CONNECTION="fixture-ssh")
        env.pop("PINENTRY_USER_DATA", None)
        result = subprocess.run([str(self.remote_gpg), "--status-fd=2", "-bsau",
                                 self.fingerprints["work"]], input="fixture\n",
                                env=env, text=True, capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("signing failed", result.stderr)
        self.commit()
        self.assert_signature("work")

    def test_outside_rex_keeps_home_key(self) -> None:
        self.env.pop("REX_BLOCK")
        self.commit()
        self.assert_signature("local")
        self.assertFalse(self.ssh_log.exists())

    def test_local_override_does_not_require_rex(self) -> None:
        self.env["GPG_SIGNING_HOST"] = "local"
        self.state.write_text('{"failed": true}')
        self.commit()
        self.assert_signature("local")
        self.assertFalse(self.ssh_log.exists())

    def test_explicit_other_key_stays_local(self) -> None:
        self.commit(f"-S{self.fingerprints['local']}")
        self.assert_signature("local")
        self.assertFalse(self.ssh_log.exists())

    def test_ssh_failure_does_not_fall_back_to_home_key(self) -> None:
        self.env["SSH_TEST_FAIL"] = "1"
        self.assertNotEqual(self.commit(check=False).returncode, 0)
        self.assert_no_commit()

    def test_remote_signing_failure_does_not_fall_back_to_home_key(self) -> None:
        self.remote_gpg.write_text("#!/bin/sh\nexit 1\n")
        self.assertNotEqual(self.commit(check=False).returncode, 0)
        self.assert_no_commit()

    def test_missing_or_disconnected_owner_fails_without_signing(self) -> None:
        for connected, owned in ((True, False), (False, True)):
            with self.subTest(connected=connected, owned=owned):
                self.set_owner("work-client", connected=connected, owned=owned)
                result = self.commit(check=False)
                self.assertIn("cannot identify the Rex pane owner", result.stderr)
                self.assert_no_commit()
                self.assertFalse(self.ssh_log.exists())

    def test_verification_is_local_when_rex_is_unavailable(self) -> None:
        self.commit()
        self.state.write_text('{"failed": true}')
        self.env["SSH_TEST_FAIL"] = "1"
        self.assert_signature("work")
        self.assertEqual(len(self.ssh_log.read_text().splitlines()), 1)


if __name__ == "__main__":
    unittest.main()
