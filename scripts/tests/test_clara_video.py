import base64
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
    def test_codec_failure_retains_the_actual_diagnostic(self):
        failure = subprocess.CalledProcessError(8, ["ffmpeg"], stderr="Unknown encoder 'libx264'\n")
        with (
            patch.object(video.subprocess, "run", side_effect=failure),
            self.assertRaisesRegex(RuntimeError, "status 8: Unknown encoder 'libx264'"),
        ):
            video.run_codec(["ffmpeg"], timeout=15)

    def test_missing_export_codec_fails_before_gpu_work_and_retains_the_request(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = video.VideoService(Path(tmp))
            (service.jobs_dir / "job-1").mkdir()
            video.atomic_json(
                service.jobs_dir / "job-1" / "job.json", {"id": "job-1", "status": "queued"}
            )
            with (
                patch.object(video.shutil, "which", return_value="/usr/bin/tool"),
                patch.object(
                    video, "run_codec", return_value=" V..... libopenh264 H.264\n A..... aac AAC\n"
                ),
                patch.object(video, "workflow") as workflow,
            ):
                service.generate(self.settings())
            workflow.assert_not_called()
            job = service.get("job-1")
            self.assertEqual(job["status"], "failed")
            self.assertIn("libx264", job["error"])
            self.assertIn("No GPU render was started", job["error"])

    def test_silent_video_does_not_require_an_audio_encoder(self):
        with (
            patch.object(video.shutil, "which", return_value="/usr/bin/tool"),
            patch.object(video, "run_codec", return_value=" V..... libx264 H.264\n"),
        ):
            video.check_export_tools(False)
            with self.assertRaisesRegex(RuntimeError, "aac"):
                video.check_export_tools(True)

    def test_delete_removes_video_render_frames_references_and_job_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            service = video.VideoService(root / "video")
            wan = root / "wan"
            job_id = "video-job"
            for runtime in [service.root, wan]:
                (runtime / "output" / ("tool-" + job_id) / "frames").mkdir(parents=True)
                (runtime / "output" / ("tool-" + job_id) / "video.mp4").write_bytes(b"video")
                (runtime / "input").mkdir()
                (runtime / "input" / ("tool-" + job_id + "-reference-images-1.png")).write_bytes(
                    b"copy"
                )
                (runtime / "input" / "keep.png").write_bytes(b"keep")
            (service.jobs_dir / job_id).mkdir()
            video.atomic_json(
                service.jobs_dir / job_id / "job.json", {"id": job_id, "status": "succeeded"}
            )
            with patch.object(video.wan, "ROOT", wan):
                service.active = job_id
                with self.assertRaises(BlockingIOError):
                    service.delete_job(job_id)
                service.active = None
                self.assertTrue(service.delete_job(job_id))
                self.assertFalse(service.delete_job(job_id))
            for runtime in [service.root, wan]:
                self.assertFalse((runtime / "output" / ("tool-" + job_id)).exists())
                self.assertEqual([p.name for p in (runtime / "input").iterdir()], ["keep.png"])
            with self.assertRaises(ValueError):
                service.delete_job("../outside")

    def settings(self, **changes):
        result = {
            "id": "job-1",
            "prompt": "A boat drifts",
            "width": 1024,
            "height": 608,
            "duration_seconds": 4,
            "steps": 5,
            "seed": 42,
        }
        result.update(changes)
        return result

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

    def test_multi_reference_graph_preserves_order_and_audio_conditioning_in_silent_output(self):
        settings = self.settings(
            include_audio=False,
            negative_prompt="flicker",
            guidance=3,
            reference_image_size="max",
            sampler="heun",
            scheduler="karras",
        )
        graph, _, _ = video.workflow(
            settings,
            "job",
            media={
                "images": ["first.png", "second.png"],
                "videos": [{"name": "motion.mkv", "audio": True}],
                "audios": ["voice.wav"],
            },
        )
        inputs = graph["5"]["inputs"]
        self.assertEqual(inputs["ref_images.ref_image_1"], ["4", 0])
        self.assertEqual(graph["22"]["inputs"]["image"], "second.png")
        self.assertEqual(inputs["ref_videos.ref_video_1"], ["43", 0])
        self.assertEqual(inputs["ref_video_audios.ref_video_audio_1"], ["43", 1])
        self.assertEqual(inputs["ref_audios.ref_audio_1"], ["61", 0])
        self.assertEqual(inputs["audio_vae"], ["12", 0])
        self.assertNotIn("13", graph)
        self.assertNotIn("14", graph)
        self.assertEqual(graph["6"]["inputs"]["prompt"], "flicker")
        self.assertEqual(graph["6"]["inputs"]["ref_audios.ref_audio_1"], ["61", 0])
        self.assertEqual(graph["7"]["inputs"]["cfg"], 3)
        self.assertEqual(graph["7"]["inputs"]["sampler_name"], "heun")
        self.assertEqual(graph["7"]["inputs"]["scheduler"], "karras")

    def test_native_reference_limits_and_extended_settings(self):
        image = {"mime": "image/png", "base64": base64.b64encode(b"\x89PNG\r\n\x1a\n").decode()}
        audio = {"mime": "audio/wav", "base64": base64.b64encode(b"audio").decode()}
        settings = self.settings(
            width=1344,
            height=768,
            duration_seconds=15,
            steps=40,
            reference_images=[image] * 9,
            reference_audios=[audio] * 3,
        )
        video.validate_input(settings)
        for changes in (
            {"reference_images": [image] * 10},
            {"reference_audios": [audio] * 4},
            {"reference": image},
            {"duration_seconds": 16},
            {"guidance": float("nan")},
            {"reference_image_size": "invalid"},
            {"reference_images": "not an array"},
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                video.validate_input({**settings, **changes})

    def test_private_reference_runtime_patch_is_bounded_and_idempotent(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "ComfyUI/comfy_extras/nodes_minimax_h3.py"
            path.parent.mkdir(parents=True)
            source = (
                "            if frames.shape[0] > frame_count:\n"
                "                frames = frames[:frame_count]\n"
                "            keep_this = True\n"
            )
            path.write_text(source)
            service = video.VideoService(root)
            service.prepare_video_reference_runtime()
            changed = path.read_text()
            self.assertNotIn("frames[:frame_count]", changed)
            self.assertIn("keep_this = True", changed)
            service.prepare_video_reference_runtime()
            self.assertEqual(path.read_text(), changed)
            path.write_text("unknown revision")
            with self.assertRaises(RuntimeError):
                service.prepare_video_reference_runtime()

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
    def test_reference_preparation_normalizes_video_and_audio_and_rejects_long_clips(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "comfy-xpu"
            (root / "input").mkdir(parents=True)
            original = root / "source.mp4"
            subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=size=128x96:rate=12:duration=2",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=sample_rate=32000:duration=2",
                    "-shortest",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "aac",
                    str(original),
                ],
                check=True,
            )
            audio = root / "source.wav"
            subprocess.run(
                ["ffmpeg", "-v", "error", "-i", str(original), "-vn", str(audio)],
                check=True,
            )
            out = root / "output"
            out.mkdir()
            service = video.VideoService(root)
            reference = {
                "mime": "video/mp4",
                "base64": base64.b64encode(original.read_bytes()).decode(),
            }
            soundtrack = {
                "mime": "audio/wav",
                "base64": base64.b64encode(audio.read_bytes()).decode(),
            }
            media, metadata = service.prepare_references(
                self.settings(reference_videos=[reference], reference_audios=[soundtrack]),
                "job",
                out,
            )
            self.assertTrue(media["videos"][0]["audio"])
            self.assertEqual(len(metadata), 2)
            self.assertAlmostEqual(metadata[0]["duration_seconds"], 2, places=1)
            probe = json.loads(
                subprocess.check_output(
                    [
                        "ffprobe",
                        "-v",
                        "error",
                        "-show_streams",
                        "-of",
                        "json",
                        str(root / "input" / media["videos"][0]["name"]),
                    ]
                )
            )
            self.assertEqual(probe["streams"][0]["r_frame_rate"], "24/1")
            probe_result = {
                "streams": [{"codec_type": "video", "width": 128, "height": 96, "duration": "16"}],
                "format": {"duration": "16"},
            }
            with (
                patch.object(
                    video.subprocess, "check_output", return_value=json.dumps(probe_result).encode()
                ),
                self.assertRaisesRegex(ValueError, "2-15"),
            ):
                service.prepare_references(self.settings(reference_videos=[reference]), "long", out)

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
