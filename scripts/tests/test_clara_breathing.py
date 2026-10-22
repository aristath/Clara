"""DSP and playback checks without downloading a model or accessing real speakers."""

import importlib.util
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

SCRIPTS = Path(__file__).resolve().parents[1]


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


generator = load("breathing_generator", "clara-breathing-generate.py")
player = load("breathing_player", "clara-breathing-player.py")


class BreathingTests(unittest.TestCase):
    def test_preset_uses_fresh_takes_until_at_least_fifteen_seconds(self):
        calls = []

        def take():
            calls.append(len(calls) + 1)
            return np.full(48000 * 2, calls[-1] / 100, dtype=np.float32)

        with patch("builtins.print"):
            pcm, count = generator.assemble_preset(take, cycles=2)
        self.assertEqual(count, 8)
        self.assertEqual(len(calls), 8)
        self.assertEqual(len(pcm), 48000 * 16)
        # Each segment came from fresh output, rather than repeating the initial take.
        self.assertEqual(len({pcm[i * 96000 + 48000] for i in range(count)}), count)

    def test_minimum_length_does_not_discard_requested_cycle_preference(self):
        with patch("builtins.print"):
            pcm, count = generator.assemble_preset(
                lambda: np.full(48000 * 8, 0.1, dtype=np.float32), cycles=3
            )
        self.assertEqual(count, 3)
        self.assertEqual(len(pcm), 48000 * 24)

    def test_unusable_takes_are_retried_but_never_pad_a_short_preset(self):
        values = iter([np.zeros(48000), np.full(48000 * 16, 0.1, dtype=np.float32)])
        with patch("builtins.print"):
            pcm, count = generator.assemble_preset(lambda: next(values), cycles=1)
        self.assertEqual(count, 1)
        self.assertGreaterEqual(len(pcm), 48000 * 15)
        with (
            patch("builtins.print"),
            patch.object(generator, "MAX_TAKE_ATTEMPTS", 3),
            self.assertRaisesRegex(ValueError, "15-second"),
        ):
            generator.assemble_preset(lambda: np.ones(200), cycles=1)

    def test_loop_has_quiet_endpoints_and_preserves_headroom(self):
        rng = np.random.default_rng(42)
        audio = np.zeros(48000 * 5, dtype=np.float32)
        audio[48000 : 48000 * 4] = rng.normal(0, 0.04, 48000 * 3)
        pcm = generator.prepare_loop(audio, 48000)
        self.assertEqual(pcm.dtype, np.dtype("int16"))
        self.assertEqual(pcm[0], 0)
        self.assertEqual(pcm[-1], 0)
        self.assertLessEqual(np.max(np.abs(pcm.astype(np.int32))), 16384)
        self.assertGreater(len(pcm), 48000 * 3)
        self.assertLess(len(pcm), len(audio))

    def test_silent_invalid_and_too_short_generations_are_rejected(self):
        for audio in [np.zeros(48000), np.ones(200), np.full(48000, np.nan)]:
            with self.assertRaises(ValueError):
                generator.prepare_loop(audio, 48000)

    def test_adapter_selection_covers_requested_breathing_styles(self):
        self.assertEqual(generator.choose_adapter("Calm slow breathing"), "slow_breathing")
        self.assertEqual(
            generator.choose_adapter("Passionate breathing with moans"), "pleasure_moan"
        )
        self.assertEqual(generator.choose_adapter("Heavy breathing"), "heavy_breathing")
        self.assertEqual(generator.choose_adapter("Normal breathing"), "normal_breathing")

    def test_player_loads_pcm_and_volume_control_can_mute_it(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "preset.wav"
            pcm = np.full(48000, 1000, dtype="<i2").tobytes()
            with wave.open(str(path), "wb") as output:
                output.setnchannels(1)
                output.setsampwidth(2)
                output.setframerate(48000)
                output.writeframes(pcm)
            self.assertEqual(player.load_pcm(str(path)), pcm)
            self.assertEqual(player.scaled_pcm(pcm[:200], 0), bytes(200))
            self.assertEqual(np.frombuffer(player.scaled_pcm(pcm[:200], 0.25), "<i2")[0], 250)

    def test_player_decodes_opus_once_without_changing_duration(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.wav"
            encoded = Path(directory) / "loop.opus"
            pcm = (np.sin(np.arange(48000) * 0.08) * 1000).astype("<i2").tobytes()
            with wave.open(str(source), "wb") as output:
                output.setnchannels(1)
                output.setsampwidth(2)
                output.setframerate(48000)
                output.writeframes(pcm)
            subprocess.run(
                [
                    "ffmpeg",
                    "-nostdin",
                    "-v",
                    "error",
                    "-i",
                    str(source),
                    "-c:a",
                    "libopus",
                    str(encoded),
                ],
                check=True,
            )
            decoded = player.load_pcm(str(encoded))
            self.assertEqual(len(decoded), len(pcm))
            self.assertGreater(np.max(np.abs(np.frombuffer(decoded, "<i2"))), 0)


if __name__ == "__main__":
    unittest.main()
