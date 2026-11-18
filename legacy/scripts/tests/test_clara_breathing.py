"""DSP and playback checks without downloading a model or accessing real speakers."""

import importlib.util
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

SCRIPTS = Path(__file__).resolve().parents[1]


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


player = load("breathing_player", "clara-breathing-player.py")


class BreathingTests(unittest.TestCase):
    def test_sequence_redraws_choices_each_cycle_and_keeps_exact_pauses(self):
        with tempfile.TemporaryDirectory() as directory:
            paths = []
            for index, level in enumerate([1000, 2000]):
                path = Path(directory) / f"take-{index}.wav"
                with wave.open(str(path), "wb") as output:
                    output.setnchannels(1)
                    output.setsampwidth(2)
                    output.setframerate(48000)
                    output.writeframes(np.full(24000, level, dtype="<i2").tobytes())
                paths.append(str(path))
            manifest = {
                "name": "relaxed",
                "presets": {
                    "relaxed": [
                        {"type": "oneOf", "names": ["a", "b"]},
                        {"type": "pause", "milliseconds": 1000},
                    ]
                },
                "recordings": {"a": [paths[0]], "b": [paths[1]]},
            }
            draws = iter(["a", "b"])
            source = player.SequenceSource(
                manifest, choose=lambda values: next(draws) if values == ["a", "b"] else values[0]
            )
            first = source.read(144000)
            second = source.read(144000)
            self.assertEqual(int.from_bytes(first[:2], "little"), 1000)
            self.assertEqual(int.from_bytes(second[:2], "little"), 2000)
            self.assertEqual(first[48000:], bytes(96000))
            self.assertEqual(second[48000:], bytes(96000))
            manifest["presets"]["relaxed"][1]["milliseconds"] = 999999999
            with self.assertRaisesRegex(ValueError, "120 seconds"):
                player.SequenceSource(manifest)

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

    def test_fade_envelope_reaches_silence_and_ramps_default_back_in(self):
        pcm = np.full(960, 10000, dtype="<i2").tobytes()
        envelope = player.GainEnvelope()
        envelope.fade_out(300)
        chunks = [envelope.apply(pcm, 0.5) for _ in range(15)]
        samples = np.frombuffer(b"".join(chunks), "<i2")
        self.assertGreater(samples[0], 4900)
        self.assertEqual(samples[-1], 0)
        self.assertTrue(np.all(np.diff(samples.astype(int)) <= 0))
        self.assertTrue(envelope.finished)
        restored = player.GainEnvelope(300)
        samples = np.frombuffer(b"".join(restored.apply(pcm, 0.5) for _ in range(15)), "<i2")
        self.assertLess(samples[0], 100)
        self.assertEqual(samples[-1], 5000)
        self.assertTrue(np.all(np.diff(samples.astype(int)) >= 0))
        self.assertFalse(restored.finished)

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
