"""Model selection reads the config file without loading model dependencies."""

import ast
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

SERVER = Path(__file__).resolve().parents[1] / "qwen3-asr-stream-server.py"
NAMES = {
    "CONFIG",
    "MODEL_REPO",
    "ROOT",
    "MODEL_NAME",
    "MODEL_REVISION",
    "LANGUAGES",
    "MODEL_CONFIG",
    "MODEL_CONTEXT_LENGTH",
}


class ASRConfigurationTests(unittest.TestCase):
    def test_language_configuration_rejects_empty_duplicate_or_unsupported_choices(self):
        nodes = ast.parse(SERVER.read_text()).body
        selected = [
            node
            for node in nodes
            if (
                isinstance(node, ast.Assign)
                and any(
                    isinstance(name, ast.Name) and name.id == "LANGUAGES" for name in node.targets
                )
            )
            or (isinstance(node, ast.If) and "LANGUAGES" in ast.unparse(node.test))
        ]
        for languages in [
            [],
            ["English", "English"],
            ["Klingon"],
            "English",
            [None],
            [["English"]],
        ]:
            with (
                self.subTest(languages=languages),
                self.assertRaisesRegex(ValueError, "Recognition languages"),
            ):
                exec(
                    compile(ast.Module(body=selected, type_ignores=[]), str(SERVER), "exec"),
                    {
                        "CONFIG": {"languages": languages},
                        "MODEL_CONFIG": {"support_languages": ["English", "Greek"]},
                    },
                )

    def test_second_instance_uses_its_configured_endpoint(self):
        nodes = ast.parse(SERVER.read_text()).body
        selected = [
            node
            for node in nodes
            if (
                isinstance(node, ast.Assign)
                and any(isinstance(name, ast.Name) and name.id == "CONFIG" for name in node.targets)
            )
            or (isinstance(node, ast.If) and ast.unparse(node.test) == "len(sys.argv) > 2")
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "audio.json"
            config = {
                "baseURL": "http://127.0.0.1:8894",
                "streamingBaseURLs": ["http://127.0.0.1:8894", "http://127.0.0.1:8895"],
                "threads": 4,
            }
            path.write_text(json.dumps(config))
            scope = {
                "json": json,
                "Path": Path,
                "sys": SimpleNamespace(argv=["server.py", str(path), "1"]),
            }
            exec(compile(ast.Module(body=selected, type_ignores=[]), str(SERVER), "exec"), scope)
            self.assertEqual(scope["CONFIG"]["baseURL"], "http://127.0.0.1:8895")
            self.assertEqual(scope["CONFIG"]["threads"], 4)
            self.assertEqual(json.loads(path.read_text()), config)

    def test_editing_one_file_selects_existing_model_files_and_revision(self):
        selected = [
            node
            for node in ast.parse(SERVER.read_text()).body
            if (
                isinstance(node, ast.Assign)
                and any(isinstance(name, ast.Name) and name.id in NAMES for name in node.targets)
            )
            or (isinstance(node, ast.FunctionDef) and node.name == "initialize")
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config_file = root / "audio.json"
            for repo, revision in [
                ("example/first-model", "commit-one"),
                ("other/second", "commit-two"),
            ]:
                snapshot = root / "snapshots" / revision
                snapshot.mkdir(parents=True)
                capacity = 65536 if repo.startswith("example/") else 32768
                (snapshot / "config.json").write_text(
                    json.dumps(
                        {
                            "support_languages": ["Greek"],
                            "thinker_config": {
                                "text_config": {"max_position_embeddings": capacity}
                            },
                        }
                    )
                )
                config_file.write_text(
                    json.dumps(
                        {
                            "model": repo,
                            "languages": ["Greek"],
                            "modelPath": str(snapshot),
                            "revision": revision,
                            "threads": 3,
                        }
                    )
                )
                model = SimpleNamespace(decode=Mock())
                context = {
                    "json": json,
                    "Path": Path,
                    "sys": SimpleNamespace(argv=["server.py", str(config_file)]),
                    "CpuEngine": lambda model=model: model,
                    "np": SimpleNamespace(zeros=Mock(return_value=[]), float32="float32"),
                    "TEMPLATE": "{context}",
                }
                exec(
                    compile(ast.Module(body=selected, type_ignores=[]), str(SERVER), "exec"),
                    context,
                )
                context["initialize"]()
                self.assertEqual(context["ROOT"], snapshot)
                self.assertEqual(context["MODEL_NAME"], repo.rsplit("/", 1)[-1])
                self.assertEqual(context["MODEL_REVISION"], revision)
                self.assertEqual(context["LANGUAGES"], ["Greek"])
                self.assertEqual(context["MODEL_CONTEXT_LENGTH"], capacity)
                model.decode.assert_called_once()


if __name__ == "__main__":
    unittest.main()
