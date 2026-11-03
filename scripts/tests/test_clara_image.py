import base64
import fcntl
import importlib.util
import struct
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "clara_image", Path(__file__).parents[1] / "clara-image-service.py"
)
image = importlib.util.module_from_spec(spec)
spec.loader.exec_module(image)
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 8 + struct.pack(">II", 1024, 608)


class ImageTests(unittest.TestCase):
    def setUp(self):
        router = patch.object(image, "ROUTER", "")
        router.start()
        self.addCleanup(router.stop)

    def test_delete_removes_terminal_job_outputs_and_copied_references_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            service = image.ImageService.__new__(image.ImageService)
            service.root = root / "image"
            service.krea_root = root / "krea"
            service.jobs = service.root / "jobs"
            service.lock = threading.RLock()
            service.active = None
            job_id = "a" * 32
            for runtime in [service.root, service.krea_root]:
                (runtime / "output" / job_id).mkdir(parents=True)
                (runtime / "output" / job_id / "image.png").write_bytes(b"image")
                (runtime / "input").mkdir()
                (runtime / "input" / (job_id + "-1.png")).write_bytes(b"copy")
                (runtime / "input" / "keep.png").write_bytes(b"keep")
            (service.jobs / job_id).mkdir(parents=True)
            image.atomic_json(
                service.jobs / job_id / "job.json", {"id": job_id, "status": "completed"}
            )
            service.active = job_id
            with self.assertRaises(BlockingIOError):
                service.delete_job(job_id)
            service.active = None
            self.assertTrue(service.delete_job(job_id))
            self.assertFalse(service.delete_job(job_id))
            for runtime in [service.root, service.krea_root]:
                self.assertFalse((runtime / "output" / job_id).exists())
                self.assertEqual([p.name for p in (runtime / "input").iterdir()], ["keep.png"])
            with self.assertRaises(ValueError):
                service.delete_job("../outside")

    def test_krea_styles_and_reference_dispatch_preserve_the_written_prompt(self):
        request = {
            "model": "krea",
            "prompt": "My identity.\n\nMy scene.\n\nPurple retro anime style",
            "style": {
                "id": "retroanime",
                "filename": "krea2_retroanime.safetensors",
                "strength": 0.7,
            },
            "reid_strength": 0.8,
            "ref_images": [base64.b64encode(PNG).decode()],
        }
        settings, refs = image.normalize(request)
        graph = image.workflow(settings, "job", ["source.png"])
        self.assertEqual(settings["model"], "krea2_moody_v3_fp8.safetensors")
        self.assertEqual(graph["1"]["class_type"], "UNETLoader")
        self.assertEqual(
            graph["2"]["inputs"]["clip_name"], "krea2_quiho_abliterated_fp8.safetensors"
        )
        self.assertEqual(settings["prompt"], request["prompt"])
        self.assertEqual(len(refs), 1)
        self.assertEqual(graph["20"]["inputs"]["model"], ["41", 0])
        self.assertEqual(graph["30"]["inputs"]["model"], ["20", 0])
        self.assertEqual(graph["21"]["inputs"]["model"], ["30", 0])
        self.assertEqual(graph["20"]["inputs"]["strength_model"], 0.8)
        self.assertTrue(graph["21"]["inputs"]["kv_cache"])
        self.assertEqual(graph["4"]["inputs"]["prompt"], request["prompt"])
        self.assertEqual(graph["9"]["inputs"]["filename_prefix"], "job/image")
        settings, _ = image.normalize({"model": "krea-lusty", "prompt": "Text only"})
        graph = image.workflow(settings, "text")
        self.assertNotIn("20", graph)
        self.assertNotIn("11", graph)
        self.assertEqual(graph["1"]["inputs"]["unet_name"], "lusty_krea2_q8_0.gguf")
        self.assertEqual(
            graph["2"]["inputs"]["clip_name"], "krea2_quiho_abliterated_fp8.safetensors"
        )

    def test_default_stack_replaces_anatomy_before_identity_and_style_regardless_of_flags(self):
        for model in ("krea", "krea-lusty"):
            for flag in (None, False, True):
                for reference in (False, True):
                    for styled in (False, True):
                        with self.subTest(
                            model=model, explicit=flag, reference=reference, style=styled
                        ):
                            request = {
                                "model": model,
                                "prompt": "A woman walks beside a dog in the countryside.",
                                "nsfw": flag,
                            }
                            if flag is not None:
                                request["explicit"] = flag
                            if styled:
                                request["style"] = {
                                    "filename": "krea2_retroanime.safetensors",
                                    "strength": 0.7,
                                }
                            settings, _ = image.normalize(request)
                            graph = image.workflow(
                                settings, "job", ["source.png"] if reference else []
                            )
                            self.assertIs(settings["explicit"], flag is True)
                            last = ["1", 0]
                            expected = (
                                ("realism_engine_krea2_v3.1.safetensors", 0.7),
                                ("krea2_penetration_control_v4.safetensors", 1.0),
                            )
                            for key, (filename, strength) in enumerate(expected, 40):
                                self.assertEqual(
                                    graph[str(key)]["inputs"],
                                    {
                                        "model": last,
                                        "lora_name": filename,
                                        "strength_model": strength,
                                    },
                                )
                                last = [str(key), 0]
                            adapters = [
                                node["inputs"]["lora_name"]
                                for node in graph.values()
                                if node["class_type"] == "LoraLoaderModelOnly"
                            ]
                            self.assertFalse(any("romix_anatomy" in name for name in adapters))
                            self.assertEqual(len(adapters), 2 + reference + styled)
                            if reference:
                                self.assertEqual(graph["20"]["inputs"]["model"], last)
                                last = ["20", 0]
                            if styled:
                                self.assertEqual(graph["30"]["inputs"]["model"], last)
                                last = ["30", 0]
                            if reference:
                                self.assertEqual(graph["21"]["inputs"]["model"], last)
                                last = ["21", 0]
                            self.assertEqual(graph["16"]["inputs"]["model"], last)
                            self.assertEqual(graph["18"]["inputs"]["model"], last)

    def test_explicit_requires_a_boolean_and_a_compatible_model(self):
        for flag in ("true", "false", 1, 0, None, [], {}):
            with self.subTest(explicit=flag), self.assertRaisesRegex(ValueError, "boolean"):
                image.normalize({"model": "krea", "prompt": "A garden.", "explicit": flag})
        with self.assertRaisesRegex(ValueError, "Krea"):
            image.normalize({"model": "qwen-image-2.1", "prompt": "A garden.", "explicit": True})
        for filename, _ in image.DEFAULT_LORAS:
            with self.assertRaisesRegex(ValueError, "Select content adapters"):
                image.normalize(
                    {
                        "model": "krea",
                        "prompt": "A garden.",
                        "explicit": False,
                        "style": {"filename": filename, "strength": 1},
                    }
                )

    def test_missing_default_adapter_rejects_before_submission_and_recovers_when_installed(self):
        with tempfile.TemporaryDirectory() as tmp:
            service = image.ImageService.__new__(image.ImageService)
            service.root = Path(tmp) / "qwen"
            service.krea_root = Path(tmp) / "krea"
            service.krea_runtime = {"backend": "CUDA"}
            loras = service.krea_root / "models/loras"
            loras.mkdir(parents=True)
            for missing, _ in image.DEFAULT_LORAS:
                for filename, _ in image.DEFAULT_LORAS:
                    path = loras / filename
                    if filename == missing:
                        path.unlink(missing_ok=True)
                    else:
                        path.write_bytes(b"installed")
                for flag in (False, True):
                    with (
                        self.subTest(missing=missing, explicit=flag),
                        self.assertRaisesRegex(ValueError, "selected adapters"),
                    ):
                        service.submit({"model": "krea", "prompt": "A garden", "explicit": flag})
            for filename, _ in image.DEFAULT_LORAS:
                (loras / filename).write_bytes(b"installed")
            service.lock = threading.RLock()
            service.active = "existing-job"
            with self.assertRaisesRegex(BlockingIOError, "busy"):
                service.submit({"model": "krea", "prompt": "A garden", "explicit": False})

    def test_krea_rejects_extra_references_and_invalid_adapter_requests(self):
        for change in [
            {"ref_images": [base64.b64encode(PNG).decode()] * 2},
            {"model": "unknown"},
            {"reid_strength": float("nan")},
            {"style": {"filename": "../../foreign.safetensors", "strength": 1}},
            {"style": {"filename": "krea2_retroanime.safetensors", "strength": 3}},
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                image.normalize({"model": "krea", "prompt": "Test", **change})

    def test_default_and_ten_ordered_references_reach_qualified_workflow(self):
        settings, refs = image.normalize(
            {
                "prompt": "A comic",
                "width": 1024,
                "height": 608,
                "ref_images": [base64.b64encode(PNG).decode()] * 10,
            }
        )
        self.assertEqual(
            (settings["guidance"], settings["sampler"], settings["scheduler"], settings["steps"]),
            (1, "euler", "simple", 25),
        )
        graph = image.workflow(settings, "job", [f"ref-{i}.png" for i in range(10)])
        self.assertEqual(
            graph["1"]["inputs"], {"unet_name": image.MODEL, "weight_dtype": "default"}
        )
        self.assertEqual(graph["2"]["inputs"], {"clip_name": image.ENCODER, "type": "qwen_image"})
        self.assertEqual(
            graph["6"]["inputs"], {"model": ["1", 0], "device": "auto", "dtype": "default"}
        )
        for index in range(1, 11):
            link = graph["4"]["inputs"][f"images.image_{index}"]
            self.assertEqual(graph[link[0]]["inputs"]["image"], f"ref-{index - 1}.png")
        self.assertEqual(len(refs), 10)

    def test_invalid_and_unsupported_requests_are_rejected(self):
        cases = [
            {"width": 65},
            {"ref_images": ["bad"]},
            {"ref_images": [""] * 11},
            {"sample_params": {"guidance": {"txt_cfg": float("nan")}}},
            {"sample_params": {"sample_method": "missing"}},
            {"init_image": "x"},
            {"strength": 0.5},
            {"output_format": "jpeg"},
            {"batch_count": 2},
        ]
        for change in cases:
            with self.subTest(change=change), self.assertRaises(ValueError):
                image.normalize({"prompt": "test", **change})

    def service(self, root):
        service = image.ImageService.__new__(image.ImageService)
        service.root = root / "qwen-image21-b60/int8-comfy"
        service.jobs = service.root / "jobs"
        for path in (service.jobs, service.root / "input", root / "minimax-h3-b60/runtime/locks"):
            path.mkdir(parents=True)
        service.lock = threading.RLock()
        service.active = None
        service.stopping = False
        service.cancel = threading.Event()
        service.worker = None
        return service

    def test_router_owns_execution_and_terminal_state_follows_restoration(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.service(Path(directory))
            service.krea_root = Path(directory) / "krea"
            service.krea_runtime = {"pipeline": "krea2-cuda"}
            loras = service.krea_root / "models/loras"
            loras.mkdir(parents=True)
            for filename, _ in image.DEFAULT_LORAS:
                (loras / filename).write_bytes(b"installed")
            with (
                patch.object(image, "ROUTER", "http://router"),
                patch.object(threading.Thread, "start"),
            ):
                job = service.submit({"prompt": "test", "width": 1024, "height": 608})
            output = service.krea_root / "output" / job["id"] / "image.png"
            output.parent.mkdir(parents=True)
            output.write_bytes(PNG)

            def execute(worker, payload, cancelled):
                self.assertEqual(worker, "image")
                self.assertEqual(payload["runtime"], "krea")
                self.assertEqual(payload["workflow"]["4"]["inputs"]["text"], "test")
                self.assertEqual(service.get(job["id"])["status"], "generating")
                return {
                    "prompt_id": "comfy-id",
                    "system_stats": {"devices": [{"type": "cuda"}]},
                    "history": {
                        "outputs": {
                            "9": {"images": [{"subfolder": job["id"], "filename": "image.png"}]}
                        }
                    },
                }

            with (
                patch.object(image, "ROUTER", "http://router"),
                patch.object(image, "run_media", side_effect=execute) as run,
                patch.object(
                    image.subprocess, "Popen", side_effect=AssertionError("gateway allocated GPU")
                ),
            ):
                service.generate(*service.worker._args)
            run.assert_called_once()
            result = service.get(job["id"])
            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["result"]["backend"], "CUDA ComfyUI")

    def test_busy_video_lock_rejects_before_a_job_is_created(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.service(Path(directory))
            with (Path(directory) / "minimax-h3-b60/runtime/locks/0000:0e:00.0.lock").open(
                "a"
            ) as gpu:
                fcntl.flock(gpu, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaisesRegex(BlockingIOError, "no job was submitted"):
                    service.submit({"prompt": "test"})
            self.assertFalse(list(service.jobs.iterdir()))

    def test_cancellation_publishes_terminal_state_after_worker_exit_and_lock_release(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.service(Path(directory))
            with patch.object(threading.Thread, "start"):
                job = service.submit({"prompt": "test"})
            gpu = service.worker._args[2]
            service.cancel.set()
            process = Mock()
            process.poll.return_value = None
            order = []
            original = service.update

            def update(job_id, **values):
                if values.get("status") in image.TERMINAL:
                    self.assertTrue(gpu.closed)
                    self.assertEqual(order, ["remove", "wait"])
                return original(job_id, **values)

            process.wait.side_effect = lambda **_kwargs: order.append("wait")
            with (
                patch.object(service, "request", side_effect=OSError),
                patch.object(service, "update", side_effect=update),
                patch.object(service, "remove_worker", side_effect=lambda: order.append("remove")),
                patch.object(image.subprocess, "Popen", return_value=process),
            ):
                service.generate(*service.worker._args)
            self.assertEqual(service.get(job["id"])["status"], "cancelled")
            self.assertIsNone(service.active)

    def test_failed_cleanup_keeps_job_nonterminal_and_gpu_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.service(Path(directory))
            with patch.object(threading.Thread, "start"):
                job = service.submit({"prompt": "test"})
            gpu = service.worker._args[2]
            service.cancel.set()
            process = Mock()
            process.poll.return_value = None
            with (
                patch.object(service, "request", side_effect=OSError),
                patch.object(service, "remove_worker", side_effect=RuntimeError("still alive")),
                patch.object(image.subprocess, "Popen", return_value=process),
            ):
                service.generate(*service.worker._args)
            self.assertNotIn(service.get(job["id"])["status"], image.TERMINAL)
            self.assertFalse(gpu.closed)
            self.assertTrue(service.stopping)
            gpu.close()

    def test_restart_reconciles_worker_without_replaying_accepted_job(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            job_dir = root / "jobs" / ("a" * 32)
            job_dir.mkdir(parents=True)
            image.atomic_json(job_dir / "job.json", {"id": "a" * 32, "status": "generating"})
            with (
                patch.object(image.ImageService, "verify_runtime"),
                patch.object(image.ImageService, "remove_worker") as remove,
            ):
                service = image.ImageService(root)
            remove.assert_called_once()
            self.assertEqual(service.get("a" * 32)["status"], "failed")
            self.assertIsNone(service.worker)
            service.singleton.close()

    def test_foreign_container_is_not_removed(self):
        service = image.ImageService.__new__(image.ImageService)
        with patch.object(
            image.subprocess, "run", return_value=Mock(returncode=0, stdout="other", stderr="")
        ) as run:
            with self.assertRaisesRegex(RuntimeError, "another container"):
                service.remove_worker()
            self.assertEqual(run.call_count, 1)


if __name__ == "__main__":
    unittest.main()
