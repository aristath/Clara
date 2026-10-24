"""Exercise conversion and deletion boundaries using disposable fixture files only."""

import base64
import hashlib
import importlib.util
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "speech_migration", Path(__file__).resolve().parents[1] / "migrate-speech-recordings.py"
)
migration = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(migration)


class SpeechMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.assets = self.root / "users/user-1/assets"
        self.assets.mkdir(parents=True)
        (self.root / "shared").mkdir()
        (self.root / "shared/service-auth.json").write_text('{"token":"test-only"}')
        self.id = "approved-speech"
        self.wav = self.assets / (self.id + ".wav")
        self.wav.write_bytes(b"RIFF-original-speech")
        self.meta = self.assets / (self.id + ".meta.json")
        self.record = {
            "id": self.id,
            "storageKey": self.wav.name,
            "mimeType": "audio/wav",
            "filename": "hello.wav",
            "sizeBytes": self.wav.stat().st_size,
            "sha256": hashlib.sha256(self.wav.read_bytes()).hexdigest(),
            "createdAt": 123,
            "description": "An expression",
            "people": ["Clara"],
            "tags": ["voice"],
            "provenance": {
                "tool": "generate_speech",
                "prompt": "Hello John.",
                "parameters": {
                    "text": "Hello John.",
                    "mode": "custom",
                    "voice": "Vivian",
                    "seed": 3,
                    "generation": {
                        "seed": 17,
                        "model": "Qwen",
                        "revision": "pinned",
                        "instructions": "Warmly.",
                        "generation_options": {"top_k": 50, "subtalker_top_k": 50},
                    },
                },
            },
        }
        self.meta.write_bytes(migration.encoded(self.record))
        self.recovery = self.meta.with_name(self.meta.name + ".bak")
        self.recovery.write_bytes(migration.encoded(self.record))
        self.chat = self.root / "users/user-1/chats/chat.md"
        self.chat.parent.mkdir()
        self.header = (
            "=== CHAT DIVIDER: CLARA - 2026-10-24T00:00:00Z - AUDIO - ID=1.0.0 - META={} ===\n"
        )
        self.part = {
            "type": "audio",
            "assetId": self.id,
            "mimeType": "audio/wav",
            "filename": "hello.wav",
            "transcript": "Hello John.",
            "source": "tool",
            "custom": 3,
        }
        self.prefix = '---\n{"format":1}\n---\n'
        self.suffix = (
            "=== CHAT DIVIDER: CLARA - now - MESSAGE - ID=1.1.0 - META={} ===\nMy own words.\n"
        )
        self.original_chat = self.prefix + self.header + json.dumps(self.part) + "\n" + self.suffix
        self.chat.write_text(self.original_chat)
        self.requests = patch.object(migration, "request_json", side_effect=self.request)
        self.requests.start()

    def tearDown(self):
        self.requests.stop()
        self.temporary.cleanup()

    def request(self, url, data=None, headers=None):
        if url.endswith("/prepare"):
            return {
                "input": data,
                "identity": {"model": "Qwen", "revision": "pinned", "device": "cpu"},
            }
        return json.loads(self.meta.read_bytes())

    def publish(self):
        return migration.publish(self.root, "user-1", [self.id], "http://tts")

    def finalize(self):
        return migration.finalize(self.root, "user-1", [self.id], "http://core")

    def test_preserves_actual_seed_and_supported_controls_not_cuda_decoder_knobs(self):
        data = migration.speech_input(self.record)
        self.assertEqual(data["seed"], 17)
        self.assertEqual(data["instructions"], "Warmly.")
        self.assertEqual(data["top_k"], 50)
        self.assertNotIn("subtalker_top_k", data)

    def test_maps_legacy_unsigned_seeds_deterministically_without_changing_provenance(self):
        generation = self.record["provenance"]["parameters"]["generation"]
        generation["seed"] = 3396924021
        self.assertEqual(migration.speech_input(self.record)["seed"], 1249440373)
        self.assertEqual(generation["seed"], 3396924021)

    def test_online_check_validates_everything_without_publishing(self):
        result = migration.publish(self.root, "user-1", [self.id], "http://tts", apply=False)
        self.assertEqual(result["validated"], 1)
        self.assertEqual(json.loads(self.meta.read_bytes()), self.record)
        self.assertEqual(self.chat.read_text(), self.original_chat)
        self.assertTrue(self.wav.exists())
        self.assertFalse((self.assets / (self.id + ".speech.json")).exists())

    def test_publishes_same_id_preserving_metadata_and_original_audio_until_verification(self):
        result = self.publish()
        converted = json.loads(self.meta.read_bytes())
        self.assertEqual(result["audio_files_deleted"], 0)
        self.assertTrue(self.wav.exists())
        self.assertEqual(converted["id"], self.record["id"])
        for key in ["createdAt", "description", "people", "tags", "provenance"]:
            self.assertEqual(converted[key], self.record[key])
        self.assertEqual(converted["mimeType"], migration.MIME)
        self.assertEqual(json.loads(self.recovery.read_bytes()), converted)
        recipe = self.assets / converted["storageKey"]
        self.assertEqual(migration.digest(recipe.read_bytes()), converted["sha256"])
        self.assertFalse(
            any(path.name.startswith(".speech-migration-") for path in self.assets.iterdir())
        )

    def test_changes_only_audio_metadata_and_leaves_the_conversation_bytes_intact(self):
        self.publish()
        updated = self.chat.read_text()
        self.assertTrue(updated.startswith(self.prefix + self.header))
        self.assertTrue(updated.endswith(self.suffix))
        body = updated[len(self.prefix + self.header) : -len(self.suffix)]
        part = json.loads(body)
        self.assertEqual(part["assetId"], self.id)
        self.assertEqual(part["transcript"], self.part["transcript"])
        self.assertEqual(part["custom"], 3)
        self.assertEqual(part["mimeType"], migration.MIME)

    def test_does_not_create_a_metadata_recovery_copy_if_none_existed(self):
        self.recovery.unlink()
        self.publish()
        self.assertFalse(self.recovery.exists())

    def test_publish_is_resumable_and_does_not_repeat_preparation(self):
        self.publish()
        with patch.object(
            migration, "request_json", side_effect=AssertionError("Unexpected preparation")
        ):
            self.assertEqual(self.publish()["audio_parts_updated"], 0)

    def test_refuses_changed_originals_without_writing_a_recipe_or_chat(self):
        self.wav.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "differs"):
            self.publish()
        self.assertEqual(json.loads(self.meta.read_bytes()), self.record)
        self.assertEqual(self.chat.read_text(), self.original_chat)
        self.assertFalse((self.assets / (self.id + ".speech.json")).exists())

    def test_unknown_recordings_and_other_models_are_rejected_without_deletion(self):
        for mutation in [{"provenance": {}}, {"deleted": True}]:
            with self.assertRaises(ValueError):
                migration.speech_input({**self.record, **mutation})
        with (
            patch.object(
                migration,
                "request_json",
                return_value={"input": {}, "identity": {"model": "Other", "revision": "other"}},
            ),
            self.assertRaisesRegex(ValueError, "checkpoint"),
        ):
            self.publish()
        self.assertTrue(self.wav.exists())

    def test_requires_complete_successful_replay_before_removing_audio(self):
        self.publish()
        with (
            patch.object(migration, "verify_replay", side_effect=ValueError("failed")),
            self.assertRaises(ValueError),
        ):
            self.finalize()
        self.assertTrue(self.wav.exists())
        self.assertNotIn(
            "verified_recipe_sha256", json.loads(self.meta.read_bytes())["speech_migration"]
        )

    def test_removes_only_the_verified_original_and_is_idempotent(self):
        other = self.assets / "unrelated.wav"
        other.write_bytes(b"keep this recording")
        self.publish()
        with patch.object(migration, "verify_replay", return_value={"seed": 17}) as replay:
            self.assertEqual(self.finalize()["audio_files_deleted"], 1)
            self.assertEqual(self.finalize()["audio_files_deleted"], 0)
            self.assertEqual(replay.call_count, 1)
        self.assertFalse(self.wav.exists())
        self.assertEqual(other.read_bytes(), b"keep this recording")

    def test_resumes_if_unlink_was_interrupted_after_successful_verification(self):
        self.publish()
        unlink = Path.unlink

        def interrupted(path, *args, **kwargs):
            if path == self.wav:
                raise OSError("interrupted")
            return unlink(path, *args, **kwargs)

        with patch.object(migration, "verify_replay", return_value={"seed": 17}) as replay:
            with patch.object(Path, "unlink", interrupted), self.assertRaises(OSError):
                self.finalize()
            self.assertEqual(self.finalize()["audio_files_deleted"], 1)
            self.assertEqual(replay.call_count, 1)

    def test_rejects_an_unrelated_destination_file(self):
        (self.assets / (self.id + ".speech.json")).write_text("unrelated")
        with self.assertRaisesRegex(ValueError, "unrelated"):
            self.publish()
        self.assertEqual(json.loads(self.meta.read_bytes()), self.record)
        self.assertTrue(self.wav.exists())

    def test_rejects_path_traversal(self):
        with self.assertRaises(ValueError):
            migration.record_path(self.root, "user-1", "../other")


class ReplayReceiptTests(unittest.TestCase):
    def replay(self, events):
        payload = b"".join(migration.encoded(event).replace(b"\n", b"") + b"\n" for event in events)
        with patch.object(migration.urllib.request, "urlopen", return_value=io.BytesIO(payload)):
            return migration.verify_replay("http://core", "approved", {})

    def test_requires_audio_and_a_normal_cpu_completion_receipt(self):
        audio = {"type": "audio", "pcm": base64.b64encode(b"\x01\0").decode()}
        done = {
            "type": "done",
            "metadata": {"device": "cpu", "sample_rate": 24000, "finish_reason": "stop"},
        }
        self.assertEqual(self.replay([audio, done])["device"], "cpu")
        for events in [
            [audio],
            [done],
            [audio, {"type": "error"}],
            [audio, {"type": "done", "metadata": {**done["metadata"], "finish_reason": "length"}}],
        ]:
            with self.assertRaises(ValueError):
                self.replay(events)


class ShutdownGuardTests(unittest.TestCase):
    def test_accepts_stopped_or_failed_units_only_with_no_process_and_a_closed_port(self):
        for state in ["inactive", "failed"]:
            result = subprocess.CompletedProcess([], 0, f"ActiveState={state}\nMainPID=0\n")
            with (
                patch.object(migration.subprocess, "run", return_value=result),
                patch.object(
                    migration.socket, "create_connection", side_effect=ConnectionRefusedError
                ),
            ):
                self.assertTrue(migration.core_stopped("http://127.0.0.1:3000"))

    def test_rejects_live_processes_and_stray_listeners(self):
        for state, pid in [("active", "12"), ("activating", "0"), ("failed", "12")]:
            result = subprocess.CompletedProcess([], 0, f"ActiveState={state}\nMainPID={pid}\n")
            with patch.object(migration.subprocess, "run", return_value=result):
                self.assertFalse(migration.core_stopped("http://127.0.0.1:3000"))
        result = subprocess.CompletedProcess([], 0, "ActiveState=failed\nMainPID=0\n")
        with (
            patch.object(migration.subprocess, "run", return_value=result),
            patch.object(migration.socket, "create_connection"),
        ):
            self.assertFalse(migration.core_stopped("http://127.0.0.1:3000"))


if __name__ == "__main__":
    unittest.main()
