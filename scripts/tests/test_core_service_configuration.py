"""Voice configuration must target the standalone Core service."""

import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


class CoreServiceConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name)
        self.units = self.home / ".config/systemd/user"
        self.units.mkdir(parents=True)
        self.core = self.units / "clara.service"
        self.original = (
            (ROOT / "systemd/clara.service")
            .read_text()
            .replace(" --env CLARA_ASR_BACKEND=qwen", "")
            .replace(" --env ASR_BASE_URL=http://127.0.0.1:8894", "")
        )
        self.core.write_text(self.original)
        self.tts = self.units / "clara-media-b60.service"
        self.tts.write_text((ROOT / "systemd/clara-media-b60.service").read_text())

    def run_script(self, name):
        with patch("pathlib.Path.home", return_value=self.home):
            runpy.run_path(str(ROOT / "scripts" / name))

    def test_qwen_targets_core_and_preserves_original_backup_on_repeat(self):
        self.run_script("configure-qwen3-asr.py")
        configured = self.core.read_text()
        self.assertEqual(configured.count("--env CLARA_ASR_BACKEND=qwen"), 1)
        backup = self.units / "clara.service.before-qwen-asr"
        self.assertEqual(backup.read_text(), self.original)
        self.run_script("configure-qwen3-asr.py")
        self.assertEqual(self.core.read_text(), configured)
        self.assertEqual(backup.read_text(), self.original)
        self.assertFalse((self.units / "clara-tui-window.service").exists())

    def test_streaming_configuration_updates_core_and_gateway_idempotently(self):
        tts_original = self.tts.read_text()
        self.run_script("configure-clara-streaming-voice.py")
        configured = self.core.read_text()
        gateway = self.tts.read_text()
        self.assertEqual(configured.count("--env CLARA_ASR_BACKEND=qwen"), 1)
        self.assertEqual(configured.count("--env ASR_BASE_URL=http://127.0.0.1:8894"), 1)
        self.assertIn("--env QWEN_ASR_DEVICE=cpu", gateway)
        self.assertIn("--env QWEN_ASR_PERSISTENT_URL=http://127.0.0.1:8894", gateway)
        self.assertEqual(
            (self.units / "qwen3-asr-cpu.service").read_text(),
            (ROOT / "scripts/qwen3-asr-cpu.service").read_text(),
        )
        self.run_script("configure-clara-streaming-voice.py")
        self.assertEqual(self.core.read_text(), configured)
        self.assertEqual(self.tts.read_text(), gateway)
        self.assertEqual((self.units / "clara.service.before-cpu-asr").read_text(), self.original)
        self.assertEqual(
            (self.units / "clara-media-b60.service.before-cpu-asr").read_text(), tts_original
        )


if __name__ == "__main__":
    unittest.main()
