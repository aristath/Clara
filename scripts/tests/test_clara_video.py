import importlib.util
import json
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "clara_video", Path(__file__).parents[1] / "clara-video-service.py"
)
video = importlib.util.module_from_spec(spec)
spec.loader.exec_module(video)


class VideoTests(unittest.TestCase):
    def settings(self, **changes):
        return dict(
            id="job-1",
            prompt="A boat drifts",
            width=1024,
            height=608,
            duration_seconds=4,
            steps=5,
            seed=42,
            **changes,
        )

    def test_frame_packet_crops_to_exact_duration_without_audio_vae(self):
        graph, frames, native = video.workflow(
            self.settings(include_audio=False), "tool-job-1", "reference.webp"
        )
        self.assertEqual((frames, native), (96, 107))
        self.assertEqual(graph["5"]["inputs"]["ref_images.ref_image_1"], ["4", 0])
        self.assertNotIn("audio_vae", graph["5"]["inputs"])
        self.assertNotIn("start_image", graph["5"]["inputs"])
        self.assertEqual(graph["10"]["inputs"]["length"], 96)
        self.assertFalse(
            any(node["class_type"] in ("VAEDecodeAudio", "SaveAudio") for node in graph.values())
        )
        self.assertNotIn("12", graph)

    def test_audio_is_decoded_and_saved_by_default_or_explicitly_when_enabled(self):
        for settings in [self.settings(), self.settings(include_audio=True)]:
            graph, _, _ = video.workflow(settings, "tool-job-1")
            self.assertEqual(
                graph["12"]["inputs"]["vae_name"], "minimax_h3_audio_vae_fp32.safetensors"
            )
            self.assertEqual(graph["13"]["inputs"]["samples"], ["8", 1])
            self.assertEqual(graph["14"]["inputs"]["audio"], ["13", 0])

    def test_generic_text_only_workflow_has_no_reference_node(self):
        graph, _, _ = video.workflow(self.settings(), "tool-job-1")
        self.assertNotIn("4", graph)
        self.assertNotIn("ref_images.ref_image_1", graph["5"]["inputs"])

    def test_settings_reject_unsafe_or_unsupported_requests(self):
        for changes in [
            {"id": "../escape"},
            {"duration_seconds": 1.1},
            {"width": 1000},
            {"steps": True},
            {"audio": True},
            {"include_audio": "false"},
            {"include_audio": 0},
            {"include_audio": None},
        ]:
            settings = self.settings()
            settings.update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                video.validate_input(settings)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
    def test_actual_export_synchronizes_audio_and_video_or_omits_audio_when_disabled(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            frame = root / "frame.png"
            audio = root / "audio.flac"
            subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=size=256x256",
                    "-frames:v",
                    "1",
                    str(frame),
                ],
                check=True,
            )
            listing = root / "frames.txt"
            listing.write_text((f"file '{frame}'\n") * 24)
            for audio_seconds in (0.5, 1.5):
                subprocess.run(
                    [
                        "ffmpeg",
                        "-v",
                        "error",
                        "-y",
                        "-f",
                        "lavfi",
                        "-i",
                        f"sine=frequency=440:sample_rate=32000:duration={audio_seconds}",
                        str(audio),
                    ],
                    check=True,
                )
                for enabled in (True, False):
                    with self.subTest(audio_seconds=audio_seconds, include_audio=enabled):
                        output = root / f"clip-{audio_seconds}-{enabled}.mp4"
                        subprocess.run(
                            video.export_command(
                                "ffmpeg", listing, output, 24, audio if enabled else None
                            ),
                            check=True,
                        )
                        probe = json.loads(
                            subprocess.check_output(
                                [
                                    "ffprobe",
                                    "-v",
                                    "error",
                                    "-show_streams",
                                    "-show_format",
                                    "-of",
                                    "json",
                                    str(output),
                                ]
                            )
                        )
                        settings = self.settings(include_audio=enabled)
                        settings.update(width=256, height=256, duration_seconds=1)
                        track = video.validate_output(probe, settings, 24)
                        self.assertEqual(track is not None, enabled)
                        settings["include_audio"] = not enabled
                        with self.assertRaises(RuntimeError):
                            video.validate_output(probe, settings, 24)
                        subprocess.run(
                            ["ffmpeg", "-v", "error", "-i", str(output), "-f", "null", "-"],
                            check=True,
                        )

    def test_idempotent_admission_persists_and_never_restarts_accepted_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            finish = threading.Event()
            with patch.object(
                video.VideoService, "generate", side_effect=lambda _settings: finish.wait(5)
            ) as generate:
                service = video.VideoService(root)
                try:
                    first = service.submit(self.settings())
                    self.assertEqual(service.submit(self.settings()), first)
                    changed = self.settings()
                    changed["prompt"] = "A different boat"
                    with self.assertRaises(ValueError):
                        service.submit(changed)
                    self.assertEqual(generate.call_count, 1)
                    self.assertTrue((root / "video-jobs/job-1/request.json").is_file())
                    self.assertTrue(service.cancel_job("job-1")["cancellation_requested"])
                    self.assertTrue(service.cancel.is_set())
                    recovered = video.VideoService(root)
                    self.assertEqual(recovered.get("job-1")["status"], "unknown")
                    self.assertEqual(generate.call_count, 1)
                finally:
                    finish.set()
                    service.worker.join()


if __name__ == "__main__":
    unittest.main()
