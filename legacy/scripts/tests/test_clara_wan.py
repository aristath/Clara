import base64
import importlib.util
import tempfile
import unittest
from pathlib import Path

import clara_wan as wan

spec = importlib.util.spec_from_file_location(
    "clara_video", Path(__file__).parents[1] / "clara-video-service.py"
)
video = importlib.util.module_from_spec(spec)
spec.loader.exec_module(video)


class WanTests(unittest.TestCase):
    def settings(self, **changes):
        value = {
            "id": "wan-test",
            "model": "wan-remix",
            "prompt": "A woman waves",
            "width": 544,
            "height": 736,
            "steps": 8,
            "seed": 42,
            "frames": 49,
            "fps": 16,
            "include_audio": False,
            "start_frame": {
                "mime": "image/png",
                "base64": base64.b64encode(b"\x89PNG\r\n\x1a\nfixture").decode(),
            },
        }
        value.update(changes)
        return value

    def test_single_and_two_endpoint_graphs_keep_stage_boundary_and_free_models(self):
        for end in (False, True):
            settings = video.validate_input(
                self.settings(
                    switch_step=3,
                    guidance_high=2,
                    guidance_low=1.5,
                    shift_high=7,
                    shift_low=6,
                    sampler_high="heun",
                    sampler_low="euler",
                    scheduler_high="normal",
                    scheduler_low="simple",
                    tile_size=384,
                    tile_overlap=32,
                    temporal_size=24,
                    temporal_overlap=4,
                )
            )
            media = dict(start_frame="start.png", **({"end_frame": "end.png"} if end else {}))
            graph, frames, native = wan.workflow(settings, "tool-wan-test", media)
            self.assertEqual((frames, native), (49, 49))
            self.assertEqual(
                graph["6"]["class_type"], "WanFirstLastFrameToVideo" if end else "WanImageToVideo"
            )
            self.assertEqual(graph["6"]["inputs"].get("end_image"), ["32", 0] if end else None)
            self.assertEqual(graph["7"]["inputs"]["end_at_step"], 3)
            self.assertEqual(graph["17"]["inputs"]["start_at_step"], 3)
            self.assertEqual(graph["7"]["inputs"]["cfg"], 2)
            self.assertEqual(graph["17"]["inputs"]["cfg"], 1.5)
            self.assertEqual(graph["7"]["inputs"]["sampler_name"], "heun")
            self.assertEqual(graph["10"]["inputs"]["shift"], 7)
            self.assertEqual(graph["20"]["inputs"]["shift"], 6)
            self.assertEqual(graph["8"]["inputs"]["tile_size"], 384)
            self.assertEqual(graph["8"]["inputs"]["temporal_size"], 24)
            self.assertEqual(graph["27"]["class_type"], "ClipProjFree")
            self.assertEqual(graph["28"]["class_type"], "ClipProjFree")
            self.assertEqual(graph["11"]["class_type"], "SaveImage")
            self.assertEqual(graph["5"]["inputs"]["text"], "")
            self.assertNotIn("VAEDecodeAudio", [node["class_type"] for node in graph.values()])

    def test_native_grid_duration_and_explicit_frames(self):
        request = self.settings(duration_seconds=3)
        del request["frames"]
        self.assertEqual(video.validate_input(request)["frames"], 49)
        self.assertEqual(
            video.validate_input(self.settings(duration_seconds=100))["duration_seconds"], 49 / 16
        )
        request = self.settings(tiled_vae=False)
        graph, _, _ = wan.workflow(
            video.validate_input(request), "tool-wan-test", {"start_frame": "start.png"}
        )
        self.assertEqual(graph["8"]["class_type"], "VAEDecode")

    def test_invalid_and_cross_model_controls_fail_before_admission(self):
        for changes in (
            {"start_frame": None},
            {"frames": 48},
            {"fps": 0},
            {"fps": True},
            {"switch_step": 8},
            {"steps": 1},
            {"include_audio": True},
            {"reference_images": []},
            {"tile_overlap": 256},
            {"temporal_overlap": 32},
            {"tiled_vae": "yes"},
            {"shift_high": float("nan")},
            {"sampler_high": 2},
            {"unknown_option": 1},
            {"model": "missing"},
        ):
            with self.subTest(changes=changes), self.assertRaises((TypeError, ValueError)):
                video.validate_input(self.settings(**changes))
        with self.assertRaisesRegex(ValueError, "require"):
            video.validate_input(self.settings(model="minimax-h3"))

    def test_endpoint_snapshots_preserve_bytes_and_roles(self):
        settings = self.settings()
        settings["end_frame"] = settings["start_frame"]
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "input").mkdir()
            (root / "out").mkdir()
            names, metadata = wan.prepare(settings, "tool-wan-test", root / "out", root)
            self.assertEqual(list(names), ["start_frame", "end_frame"])
            self.assertEqual([item["type"] for item in metadata], ["start_frame", "end_frame"])
            for name in names.values():
                self.assertEqual(
                    (root / "input" / name).read_bytes(),
                    base64.b64decode(settings["start_frame"]["base64"]),
                )

    def test_one_frame_and_native_sixteen_pixel_dimensions(self):
        settings = video.validate_input(self.settings(frames=1, width=560, height=752))
        self.assertEqual(settings["duration_seconds"], 1 / 16)
        graph, frames, _ = wan.workflow(settings, "tool-wan-test", {"start_frame": "start.png"})
        self.assertEqual(frames, 1)
        self.assertEqual(graph["6"]["inputs"]["width"], 560)

    def test_export_uses_requested_playback_rate(self):
        command = video.export_command("ffmpeg", "list", "video", 49, fps=12)
        self.assertEqual(command[command.index("-r") + 1], "12")


if __name__ == "__main__":
    unittest.main()
