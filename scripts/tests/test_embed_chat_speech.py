"""Chat speech becomes independent of its old media entry; other consumers stay intact."""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "embed_speech", Path(__file__).resolve().parents[1] / "embed-chat-speech.py"
)
embed = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(embed)


class EmbeddingTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.assets = self.root / "users/user-1/assets"
        self.assets.mkdir(parents=True)
        (self.root / "shared").mkdir()
        (self.root / "shared/service-auth.json").write_text('{"token":"test-only"}')
        self.recipe = {
            "format": "clara-speech-v1",
            "input": {"input": "Hi", "seed": 7, "voice": "Vivian", "instructions": "Warmly."},
            "identity": {"revision": "pinned"},
        }
        recipe_bytes = json.dumps(self.recipe).encode()
        (self.assets / "speech.json").write_bytes(recipe_bytes)
        self.record = {
            "id": "speech",
            "storageKey": "speech.json",
            "mimeType": embed.MIME,
            "sha256": embed.digest(recipe_bytes),
        }
        self.meta = self.assets / "speech.meta.json"
        self.meta.write_text(json.dumps(self.record))
        self.chat = self.root / "users/user-1/chats/chat.md"
        self.chat.parent.mkdir()
        self.prefix = '---\n{"id":"chat"}\n---\n'
        self.header = "=== CHAT DIVIDER: CLARA - now - AUDIO - ID=1.0.0 - META={} ===\n"
        self.suffix = (
            "=== CHAT DIVIDER: CLARA - now - MESSAGE - ID=1.1.0 - META={} ===\nMy words stay.\n"
        )
        part = {
            "type": "audio",
            "assetId": "speech",
            "filename": "speech.json",
            "mimeType": embed.MIME,
            "transcript": "Hi",
            "url": "/api/assets/speech",
        }
        self.original = self.prefix + self.header + json.dumps(part) + "\n" + self.suffix
        self.chat.write_text(self.original)

    def tearDown(self):
        self.temporary.cleanup()

    def test_check_does_not_write_and_publish_preserves_every_other_conversation_byte(self):
        self.assertFalse(embed.publish(self.root, "user-1", False)["applied"])
        self.assertEqual(self.chat.read_text(), self.original)
        result = embed.publish(self.root, "user-1", True)
        self.assertEqual(result["independent_media_copies"], 1)
        text = self.chat.read_text()
        self.assertTrue(text.startswith(self.prefix + self.header))
        self.assertTrue(text.endswith(self.suffix))
        part = json.loads(text[len(self.prefix + self.header) : -len(self.suffix)])
        self.assertEqual(
            part["speech"],
            {"mode": "custom", "language": "English", "voice": "Vivian", "instructions": "Warmly."},
        )
        self.assertNotIn("seed", part["speech"])
        self.assertEqual(part["transcript"], "Hi")
        self.assertNotIn("url", part)
        self.assertTrue(self.meta.exists())
        self.assertEqual(embed.publish(self.root, "user-1", True)["chat_files"], 0)

    def test_standalone_narration_is_not_deleted_when_a_chat_also_references_it(self):
        (self.assets / "comic.json").write_text('{"narration_asset_id":"speech"}')
        (self.assets / "comic.meta.json").write_text(
            json.dumps({"id": "comic", "storageKey": "comic.json", "mimeType": "application/json"})
        )
        self.assertEqual(embed.publish(self.root, "user-1", True)["independent_media_copies"], 0)
        self.assertIn('"speech"', self.chat.read_text())

    def test_cleanup_refuses_unpublished_or_disagreeing_message_data(self):
        with self.assertRaisesRegex(ValueError, "Publish"):
            embed.cleanup(self.root, "user-1", "http://core")
        self.assertTrue(self.meta.exists())
        self.chat.write_text(
            self.original.replace('"transcript": "Hi"', '"speech": {"wrong": true}')
        )
        with self.assertRaisesRegex(ValueError, "disagree"):
            embed.publish(self.root, "user-1", True)

    def test_failed_replay_keeps_the_old_media_copy(self):
        embed.publish(self.root, "user-1", True)
        part = {
            "type": "audio",
            "assetId": "speech",
            "speech": {
                "mode": "custom",
                "language": "English",
                "voice": "Vivian",
                "instructions": "Warmly.",
            },
            "transcript": "Hi",
        }
        with (
            patch.dict(
                embed.files,
                {"request_json": lambda *args, **kwargs: [{"content": {"parts": [part]}}]},
            ),
            patch.object(embed, "replay", side_effect=ValueError("failed")),
            self.assertRaises(ValueError),
        ):
            embed.cleanup(self.root, "user-1", "http://core")
        self.assertTrue(self.meta.exists())
        self.assertTrue((self.assets / "speech.json").exists())


if __name__ == "__main__":
    unittest.main()
