import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest


script = Path(__file__).resolve().parents[1] / "hm/modules/switchboard-config.sh"


class SwitchboardConfigTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.destination = self.root / "switchboard/config.toml"
        self.template = self.root / "template.toml"
        self.template.write_text('''
[policy]
write = "deny"
[auth.github_personal]
provider = "github"
kind = "gh_cli"
account = "fixture"
[namespace.github.personal]
provider = "github"
account = "fixture"
auth = "github_personal"
default_read = true
''')
        self.switchboard = os.environ["SWITCHBOARD_TEST_BINARY"]

    def install(self) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", "-euo", "pipefail", str(script), str(self.template),
             str(self.destination), self.switchboard],
            capture_output=True, text=True, check=False,
        )

    def test_native_validation_installs_private_config_without_state(self) -> None:
        self.assertEqual(self.install().returncode, 0)
        self.assertEqual(self.destination.read_bytes(), self.template.read_bytes())
        self.assertEqual(stat.S_IMODE(self.destination.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.destination.parent.stat().st_mode), 0o700)
        self.assertEqual(list(self.destination.parent.iterdir()), [self.destination])
        self.assertIn("retained existing", self.install().stdout)

    def test_native_validation_rejects_invalid_config_and_cleans_candidate(self) -> None:
        self.template.write_text('[namespace.github.personal]\nprovider = "github"\naccount = "fixture"\n')
        self.assertEqual(self.install().returncode, 1)
        self.assertEqual(list(self.destination.parent.iterdir()), [])

    def test_native_validation_requires_the_github_personal_namespace(self) -> None:
        self.template.write_text(self.template.read_text().replace("namespace.github.personal", "namespace.github.work"))
        self.assertEqual(self.install().returncode, 1)
        self.assertEqual(list(self.destination.parent.iterdir()), [])

    def test_existing_config_and_private_state_are_untouched(self) -> None:
        self.destination.parent.mkdir()
        self.destination.write_bytes(b"private hand-written config\x00")
        state = self.destination.parent / "state.db"
        state.write_bytes(b"private native state")
        before = self.destination.stat()
        self.assertIn("retained existing", self.install().stdout)
        self.assertEqual(self.destination.read_bytes(), b"private hand-written config\x00")
        self.assertEqual(self.destination.stat().st_ino, before.st_ino)
        self.assertEqual(state.read_bytes(), b"private native state")

    def test_existing_broken_symlink_is_untouched(self) -> None:
        self.destination.parent.mkdir()
        self.destination.symlink_to(self.root / "missing")
        self.assertIn("retained existing", self.install().stdout)
        self.assertTrue(self.destination.is_symlink())
        self.assertFalse((self.root / "missing").exists())

    def test_concurrent_config_creation_wins(self) -> None:
        validator = self.root / "validate-then-edit"
        validator.write_text(
            '#!/bin/bash\nset -eu\n'
            f'"{self.switchboard}" "$@"\n'
            f'printf "concurrent hand edit" > "{self.destination}"\n'
        )
        validator.chmod(0o700)
        self.switchboard = str(validator)
        self.assertIn("retained concurrently", self.install().stdout)
        self.assertEqual(self.destination.read_text(), "concurrent hand edit")
        self.assertEqual(list(self.destination.parent.iterdir()), [self.destination])

    def test_concurrent_directory_does_not_receive_the_candidate(self) -> None:
        validator = self.root / "validate-then-mkdir"
        validator.write_text(
            '#!/bin/bash\nset -eu\n'
            f'"{self.switchboard}" "$@"\n'
            f'mkdir "{self.destination}"\n'
        )
        validator.chmod(0o700)
        self.switchboard = str(validator)
        self.assertIn("retained concurrently", self.install().stdout)
        self.assertEqual(list(self.destination.iterdir()), [])
        self.assertEqual(list(self.destination.parent.iterdir()), [self.destination])

    def test_unavailable_validator_retains_no_partial_config(self) -> None:
        self.switchboard = str(self.root / "missing-binary")
        self.assertEqual(self.install().returncode, 1)
        self.assertEqual(list(self.destination.parent.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
