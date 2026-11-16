"""Exercise fresh setup and repeated configuration without a real GNOME session or credentials."""

import contextlib
import io
import json
import pathlib
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "configure-desktop.py"


class DesktopSetupTest(unittest.TestCase):
    def setup_desktop(self, home, argv):
        commands = []

        def run(command, **kwargs):
            commands.append((command, kwargs))
            if command[0] == "openssl":
                for flag in ["-out", "-keyout"]:
                    pathlib.Path(command[command.index(flag) + 1]).write_text("test TLS")
            return subprocess.CompletedProcess(command, 0)

        with (
            patch("pathlib.Path.home", return_value=home),
            patch("subprocess.run", side_effect=run),
            patch("sys.argv", [str(SCRIPT), *argv]),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            runpy.run_path(str(SCRIPT), run_name="__main__")
        return commands

    def test_fresh_setup_works_without_secret_service(self):
        with tempfile.TemporaryDirectory() as directory:
            home = pathlib.Path(directory)
            commands = self.setup_desktop(home, ["--user", "user-1"])
            config_path = home / ".clara/shared/desktop.json"
            config = json.loads(config_path.read_text())
            self.assertEqual(config_path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(config["port"], 1024)
            self.assertEqual(config["allowedUserIds"], ["user-1"])
            self.assertNotIn(config["password"], repr([cmd for cmd, _ in commands]))
            rdp = [cmd for cmd, _ in commands if cmd[0] == "grdctl"]
            self.assertTrue(all(cmd[1:3] == ["--headless", "rdp"] for cmd in rdp))
            self.assertIn(
                ["systemctl", "--user", "disable", "--now", "gnome-remote-desktop.service"],
                [cmd for cmd, _ in commands],
            )
            self.assertIn(
                ["systemctl", "--user", "enable", "--now", "gnome-remote-desktop-headless.service"],
                [cmd for cmd, _ in commands],
            )

    def test_repeated_setup_preserves_existing_config_and_tls(self):
        with tempfile.TemporaryDirectory() as directory:
            home = pathlib.Path(directory)
            folder = home / ".clara/desktop"
            folder.mkdir(parents=True)
            for name in ["rdp.key", "rdp.crt"]:
                (folder / name).write_text("existing TLS")
            path = home / ".clara/shared/desktop.json"
            path.parent.mkdir()
            content = json.dumps(
                {
                    "allowedUserIds": ["user-1", "other"],
                    "username": "desktop-test",
                    "password": "test-only-password",
                    "port": 1023,
                    "hostname": "127.0.0.1",
                    "guacdPort": 4822,
                }
            )
            path.write_text(content)
            commands = self.setup_desktop(home, ["--user", "user-1"])
            self.assertEqual(path.read_text(), content)
            self.assertEqual((folder / "rdp.key").read_text(), "existing TLS")
            self.assertFalse(any(cmd[0] == "openssl" for cmd, _ in commands))
            self.assertIn(
                ["grdctl", "--headless", "rdp", "set-port", "1023"], [cmd for cmd, _ in commands]
            )
            credentials = [(cmd, kwargs) for cmd, kwargs in commands if "set-credentials" in cmd]
            self.assertEqual(credentials[0][1]["input"], "test-only-password\n")
            self.assertFalse(list(folder.glob("before-*")))

    def test_setup_rejects_account_or_port_changes_before_mutating_services(self):
        with tempfile.TemporaryDirectory() as directory:
            home = pathlib.Path(directory)
            path = home / ".clara/shared/desktop.json"
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({"allowedUserIds": ["user-1"], "port": 1024}))
            for argv in [["--user", "other"], ["--user", "user-1", "--rdp-port", "3389"]]:
                with self.assertRaises(SystemExit):
                    self.setup_desktop(home, argv)


if __name__ == "__main__":
    unittest.main()
