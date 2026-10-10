import importlib.util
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
        graph, frames, native = video.workflow(self.settings(), "tool-job-1", "reference.webp")
        self.assertEqual((frames, native), (96, 107))
        self.assertEqual(graph["5"]["inputs"]["ref_images.ref_image_1"], ["4", 0])
        self.assertNotIn("audio_vae", graph["5"]["inputs"])
        self.assertNotIn("start_image", graph["5"]["inputs"])
        self.assertEqual(graph["10"]["inputs"]["length"], 96)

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
        ]:
            settings = self.settings()
            settings.update(changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                video.validate_input(settings)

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
