import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
spec = importlib.util.spec_from_file_location(
    "image_options", Path(__file__).parents[1] / "clara-image-service.py"
)
image = importlib.util.module_from_spec(spec)
spec.loader.exec_module(image)


class OptionsTests(unittest.TestCase):
    def test_all_models_use_requested_encoder_and_vae(self):
        for model in image.KREA_MODELS:
            settings, _ = image.normalize({"model": model, "prompt": "A teapot.", "adapters": []})
            graph = image.workflow(settings, "probe")
            self.assertEqual(
                graph["2"]["inputs"]["clip_name"], "krea2_quiho_abliterated_fp8.safetensors"
            )
            self.assertEqual(graph["3"]["inputs"]["vae_name"], "krea2.safetensors")
            self.assertFalse(any(n["class_type"] == "LoraLoaderModelOnly" for n in graph.values()))

    def test_only_selected_adapters_load_before_independent_style(self):
        adapter = {
            "id": "realism-engine",
            "filename": "realism_engine_krea2_v3.1.safetensors",
            "strength": "0.8",
        }
        settings, _ = image.normalize(
            {
                "model": "krea",
                "prompt": "A teapot.",
                "adapters": [adapter, adapter],
                "style": {"filename": "krea2_retroanime.safetensors", "strength": 1},
            }
        )
        graph = image.workflow(settings, "probe", ["source.png"])
        self.assertEqual(len(settings["adapters"]), 1)
        self.assertEqual(graph["40"]["inputs"]["strength_model"], 0.8)
        self.assertEqual(graph["20"]["inputs"]["model"], ["40", 0])
        self.assertEqual(graph["30"]["inputs"]["model"], ["20", 0])

    def test_router_catalog_and_requests_exclude_qwen(self):
        with patch.object(image, "ROUTER", "http://router"), tempfile.TemporaryDirectory() as tmp:
            service = image.ImageService.__new__(image.ImageService)
            service.root = Path(tmp)
            (service.root / "runtime.json").write_text("{}")
            service.krea_runtime = {"pipeline": "krea2-cuda"}
            catalog = service.capabilities()
            self.assertEqual(len(catalog["models"]), 4)
            self.assertTrue(all("qwen" not in m["model"]["id"] for m in catalog["models"]))
            self.assertEqual(
                image.normalize({"prompt": "A teapot."})[0]["model"],
                "krea2_moody_v3_fp8.safetensors",
            )
            with self.assertRaisesRegex(ValueError, "Unsupported image model"):
                image.normalize({"model": "qwen-image-2.1", "prompt": "A teapot."})

    def test_invalid_adapters_reject_before_submission(self):
        for adapters in [
            None,
            {},
            ["realism-engine"],
            [{"filename": "../foreign.safetensors"}],
            [{"filename": "valid.safetensors", "strength": float("nan")}],
            [{"filename": "valid.safetensors", "strength": True}],
        ]:
            with self.subTest(adapters=adapters), self.assertRaises(ValueError):
                image.normalize({"model": "krea", "prompt": "A teapot.", "adapters": adapters})


if __name__ == "__main__":
    unittest.main()
