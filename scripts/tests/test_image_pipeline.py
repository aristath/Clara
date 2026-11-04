"""Behavior fixtures captured from the predecessor, plus interrupted client recovery."""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).parents[2]
PIPELINE = ROOT / "data/playbooks/generate-clara-image"
sys.path.insert(0, str(ROOT / "scripts"))


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


workflow = load(PIPELINE / "krea2-workflow.py", "workflow")
client = load(PIPELINE / "krea2.py", "client")


class ImagePipelineTests(unittest.TestCase):
    def test_exact_predecessor_graphs_for_all_models_adapters_and_editing(self):
        config = json.loads((PIPELINE / "krea2.json").read_text())
        fixtures = json.loads((Path(__file__).parent / "fixtures/image-workflows.json").read_text())
        self.assertEqual(len(fixtures), 24)
        for fixture in fixtures:
            with self.subTest(model=fixture["settings"]["model"], references=fixture["references"]):
                self.assertEqual(
                    workflow.krea_workflow(
                        fixture["settings"], "probe", fixture["references"], config
                    ),
                    fixture["workflow"],
                )

    def test_composed_requests_build_real_graphs_when_optional_negative_prompt_is_omitted(self):
        config = json.loads((PIPELINE / "krea2.json").read_text())
        recipe = json.loads((PIPELINE / "recipe.json").read_text())
        with tempfile.TemporaryDirectory() as directory:

            def call(operation, values):
                env = {**os.environ, "OPERATION": operation, "RUN_ID": "parity", **values}
                return json.loads(
                    subprocess.check_output(
                        ["node", str(PIPELINE / "files.mjs")], cwd=directory, env=env, text=True
                    )
                )

            for model in recipe["models"]:
                for edit in [False, True]:
                    args = {"model": model, "style": "none", "entities": "[]"}
                    args.update(
                        {
                            "operation": "edit",
                            "instruction": "Blue shirt",
                            "input_path": "/source.png",
                        }
                        if edit
                        else {"prompt": "Teapot"}
                    )
                    prepared = call("prepare", args)
                    composed = call(
                        "compose",
                        {
                            "REQUEST": json.dumps(prepared),
                            "IDENTITIES": "[]",
                            "IMAGE_SOURCE": json.dumps(
                                {"path": "/source.png", "width": 512, "height": 512, "nsfw": False}
                            )
                            if edit
                            else "null",
                        },
                    )
                    graph = workflow.krea_workflow(
                        composed["settings"], "parity", ["source.png"] if edit else [], config
                    )
                    field = "prompt" if edit else "text"
                    self.assertEqual(graph["5"]["inputs"][field], "")
                    self.assertEqual(
                        graph["4"]["inputs"][field], "Blue shirt" if edit else "Teapot"
                    )

    def setup_client(self, directory):
        folder = Path(directory)
        config = json.loads((PIPELINE / "krea2.json").read_text())
        runtime = folder / "runtime"
        config["runtime"] = str(runtime)
        (folder / "krea2.json").write_text(json.dumps(config))
        config_weights = [
            ("diffusion_models", "checkpoint.safetensors"),
            ("text_encoders", config["encoder"]),
            ("vae", config["vae"]),
        ]
        manifest = {"weights": {}}
        for category, name in config_weights:
            path = runtime / "models" / category / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"weight")
            info = path.stat()
            manifest["weights"][category + "/" + name] = {
                "size": info.st_size,
                "mtime_ns": info.st_mtime_ns,
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            }
        (runtime / "runtime.json").write_text(json.dumps(manifest))
        config["weights"] = {name: record["sha256"] for name, record in manifest["weights"].items()}
        (folder / "krea2.json").write_text(json.dumps(config))
        request = {"model": "checkpoint.safetensors", "seed": -1, "adapters": []}
        (folder / "request.json").write_text(json.dumps(request))
        return folder

    def run_client(self, folder, dispatch):
        import clara_gpu_router

        previous = Path.cwd()
        output = io.StringIO()
        try:
            os.chdir(folder)
            with (
                patch.object(client, "__file__", str(folder / "krea2.py")),
                patch.dict(
                    os.environ,
                    {
                        "CLARA_APP_ROOT": str(ROOT),
                        "IMAGE_REQUEST_FILE": str(folder / "request.json"),
                    },
                ),
                patch.object(clara_gpu_router, "run_media", dispatch),
                patch.object(client.signal, "signal"),
                patch.object(
                    client.urllib.request,
                    "urlopen",
                    return_value=io.BytesIO(b'{"phase":"llm","error":null}'),
                ),
                contextlib.redirect_stdout(output),
            ):
                client.main()
            return json.loads(output.getvalue())
        finally:
            os.chdir(previous)

    def test_accepted_job_without_receipt_is_not_replayed(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = self.setup_client(directory)
            calls = []

            def dispatch(*args):
                calls.append(args)
                raise OSError("Lost submission response")

            with self.assertRaisesRegex(OSError, "Lost submission"):
                self.run_client(folder, dispatch)
            with self.assertRaisesRegex(RuntimeError, "not replayed"):
                self.run_client(folder, dispatch)
            self.assertEqual(len(calls), 1)
            self.assertTrue((folder / "settings.json").exists())
            self.assertGreaterEqual(json.loads((folder / "settings.json").read_text())["seed"], 0)

    def test_completed_receipt_survives_lost_client_response(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = self.setup_client(directory)
            calls = []
            receipt = {
                "path": str(folder / "image.png"),
                "mimeType": "image/png",
                "parameters": {"seed": 7},
            }

            def dispatch(*args):
                calls.append(args)
                client.atomic_json(folder / "result.json", receipt)
                raise OSError("Lost final response")

            self.assertEqual(self.run_client(folder, dispatch), receipt)
            self.assertEqual(self.run_client(folder, dispatch), receipt)
            self.assertEqual(len(calls), 1)

    def test_damaged_submission_and_missing_weights_never_become_new_jobs(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = self.setup_client(directory)

            def dispatch(*_):
                self.fail("No submission should occur")

            (folder / "submitted.json").write_text("damaged")
            with self.assertRaises(json.JSONDecodeError):
                self.run_client(folder, dispatch)
            (folder / "submitted.json").unlink()
            (folder / "runtime/models/diffusion_models/checkpoint.safetensors").unlink()
            with self.assertRaises(FileNotFoundError):
                self.run_client(folder, dispatch)
            self.assertFalse((folder / "submitted.json").exists())

    def test_frozen_weights_reject_a_new_checkpoint_under_the_same_filename(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = self.setup_client(directory)
            config = json.loads((folder / "krea2.json").read_text())
            request = json.loads((folder / "request.json").read_text())
            request["weights"] = client.verify_weights(config, request)
            weight = folder / "runtime/models/diffusion_models/checkpoint.safetensors"
            weight.write_bytes(b"replacement checkpoint")
            manifest = json.loads((folder / "runtime/runtime.json").read_text())
            info = weight.stat()
            manifest["weights"]["diffusion_models/checkpoint.safetensors"] = {
                "size": info.st_size,
                "mtime_ns": info.st_mtime_ns,
                "sha256": hashlib.sha256(weight.read_bytes()).hexdigest(),
            }
            (folder / "runtime/runtime.json").write_text(json.dumps(manifest))
            with self.assertRaisesRegex(RuntimeError, "identity differs"):
                client.verify_weights(config, request)
            request.pop("weights")
            config["weights"] = {
                name: record["sha256"] for name, record in manifest["weights"].items()
            }
            self.assertEqual(
                client.verify_weights(config, request)["diffusion_models/checkpoint.safetensors"][
                    "sha256"
                ],
                hashlib.sha256(weight.read_bytes()).hexdigest(),
            )


class ImageMigrationTests(unittest.TestCase):
    def test_preserves_custom_defaults_instructions_and_actual_historical_workflow(self):
        migrate = load(PIPELINE / "krea2-migrate.py", "migrate")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            playbook = root / "playbook"
            playbook.mkdir()
            current = json.loads((PIPELINE / "recipe.json").read_text())
            old = {
                "default_model": "krea",
                "default_subjects": ["Custom subject"],
                "default_style": "retroanime",
                "style_strength": 0.4,
                "default_adapters": [],
                "reid_strength": 0.8,
                "explicit": True,
                "models": {
                    "krea": {
                        key: value
                        for key, value in current["models"]["krea"].items()
                        if key not in {"pipeline", "name"}
                    }
                },
            }
            (playbook / "recipe.json").write_text(json.dumps(old))
            tools = json.loads((PIPELINE / "tools.json").read_text())
            tools["generate_image"]["function"]["description"] = "Custom instructions"
            (playbook / "tools.json").write_text(json.dumps(tools))
            (playbook / "playbook.json").write_text(
                json.dumps(
                    {
                        "cwd": "/custom/work",
                        "description": "Custom workflow",
                        "verbatimInputs": ["prompt"],
                    }
                )
            )
            for name in ["styles.json", "adapters.json"]:
                (playbook / name).write_bytes((PIPELINE / name).read_bytes())
            assets = root / "users/ari/assets"
            assets.mkdir(parents=True)
            fixture = json.loads(
                (Path(__file__).parent / "fixtures/image-workflows.json").read_text()
            )[16]
            folder = root / "backend/jobs/job"
            folder.mkdir(parents=True)
            settings = fixture["settings"]
            settings.pop("adapters", None)
            graph = fixture["workflow"]
            graph["2"]["inputs"]["clip_name"] = "historical-encoder.safetensors"
            (folder / "settings.json").write_text(json.dumps(settings))
            (folder / "workflow.json").write_text(json.dumps(graph))
            row = {
                "id": "saved",
                "storageKey": "saved.png",
                "filename": "saved.png",
                "provenance": {
                    "tool": "generate_image",
                    "backend_job_id": "job",
                    "parameters": {
                        "model_id": "krea",
                        "model": settings["model"],
                        "prompt": "Saved scene",
                    },
                },
            }
            path = assets / "saved.meta.json"
            path.write_text(json.dumps(row))
            writes, records, diagnostics = migrate.plan(
                playbook, root, [root / "backend"], PIPELINE
            )
            self.assertEqual(diagnostics, [])
            self.assertEqual(records, [str(path)])
            self.assertEqual(
                writes[playbook / "recipe.json"]["default_subjects"], ["Custom subject"]
            )
            self.assertEqual(writes[playbook / "krea2.json"]["defaults"]["style"], "retroanime")
            self.assertEqual(writes[playbook / "krea2.json"]["defaults"]["adapters"], [])
            self.assertEqual(
                writes[playbook / "tools.json"]["generate_image"]["function"]["description"],
                "Custom instructions",
            )
            self.assertEqual(writes[playbook / "playbook.json"]["cwd"], "/custom/work")
            frozen = writes[path]["provenance"]["parameters"]["image_generation"]
            self.assertEqual(frozen["settings"]["workflow"], graph)
            expected_adapters = [
                node["inputs"]["lora_name"]
                for key, node in graph.items()
                if node["class_type"] == "LoraLoaderModelOnly" and key not in {"20", "30"}
            ]
            self.assertEqual(
                [a["filename"] for a in frozen["settings"]["adapters"]], expected_adapters
            )
            self.assertEqual(
                frozen["settings"]["adapters"], writes[path]["provenance"]["parameters"]["adapters"]
            )
            self.assertEqual(json.loads(path.read_text()), row)  # Planning never mutates live data.
            for file, value in writes.items():
                if isinstance(value, str):
                    file.write_text(value)
                else:
                    migrate.atomic_json(file, value)
            again, records, diagnostics = migrate.plan(playbook, root, [root / "backend"], PIPELINE)
            self.assertEqual(again, {})
            self.assertEqual(records, [])
            self.assertEqual(diagnostics, [])

            # A missing historical reference stays a repairable diagnostic, not new defaults.
            source = root / "backend/input/reference.png"
            source.parent.mkdir()
            settings["reference_sha256"] = [hashlib.sha256(b"original reference").hexdigest()]
            graph["reference"] = {"class_type": "LoadImage", "inputs": {"image": source.name}}
            (folder / "settings.json").write_text(json.dumps(settings))
            (folder / "workflow.json").write_text(json.dumps(graph))
            path.write_text(json.dumps(row))
            damaged, records, diagnostics = migrate.plan(
                playbook, root, [root / "backend"], PIPELINE
            )
            self.assertEqual(records, [])
            self.assertEqual(len(diagnostics), 1)
            migrate.atomic_json(path, damaged[path])
            unchanged, _, repeated = migrate.plan(playbook, root, [root / "backend"], PIPELINE)
            self.assertEqual(unchanged, {})
            self.assertEqual(repeated, diagnostics)
            source.write_bytes(b"original reference")
            repaired, records, diagnostics = migrate.plan(
                playbook, root, [root / "backend"], PIPELINE
            )
            self.assertEqual(records, [str(path)])
            self.assertEqual(diagnostics, [])
            parameters = repaired[path]["provenance"]["parameters"]
            self.assertNotIn("image_generation_error", parameters)
            self.assertNotIn("retained_workflow", parameters)
            self.assertEqual(parameters["image_generation"]["settings"]["input_path"], str(source))


if __name__ == "__main__":
    unittest.main()
