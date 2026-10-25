"""Safety and framing contracts for the dedicated outward display."""

import io
import json
import tempfile
import unittest
from pathlib import Path

from protocol import atomic_json, attention_command, body_chunks, display_command


class ProtocolTests(unittest.TestCase):
    def test_media_cannot_be_arbitrary_commands(self):
        for value in [
            None,
            {"command": "anything"},
            {"mode": "media"},
            {"mode": "media", "mime": "text/html", "asset_id": "id"},
            {"mode": "face", "nsfw": "false"},
            {"brightness": float("nan")},
            {"brightness": True},
            {"loop": 1},
            {"loop": False},
        ]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                display_command(value)
        self.assertEqual(display_command({})["expression"], "calm")
        self.assertNotIn("loop", display_command({}))
        self.assertTrue(
            display_command(
                {"mode": "media", "mime": "video/mp4", "asset_id": "saved", "nsfw": True}
            )["nsfw"]
        )

    def test_attention_has_no_remote_acknowledge_or_arbitrary_url(self):
        for value in [
            {"acknowledged": True},
            {"chat_url": "http://elsewhere"},
            {"link_id": []},
            {"link_id": ""},
            {"sound": "false"},
        ]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                attention_command(value)
        self.assertTrue(attention_command({})["sound"])

    def test_streaming_is_bounded_and_supports_both_framings(self):
        data = b"x" * 100000
        chunks = list(body_chunks(io.BytesIO(data), {"Content-Length": str(len(data))}))
        self.assertEqual(b"".join(chunks), data)
        self.assertLessEqual(max(map(len, chunks)), 32768)
        self.assertEqual(
            b"".join(
                body_chunks(
                    io.BytesIO(b"2\r\nab\r\n1\r\nc\r\n0\r\n\r\n"), {"Transfer-Encoding": "chunked"}
                )
            ),
            b"abc",
        )

    def test_truncated_or_ambiguous_stream_never_completes(self):
        for body, headers in [
            (b"a", {"Content-Length": "2"}),
            (b"", {"Content-Length": "-1"}),
            (b"", {"Content-Length": "1", "Transfer-Encoding": "chunked"}),
            (b"2\r\na", {"Transfer-Encoding": "chunked"}),
            (b"0\r\nTrailer: x\r\n", {"Transfer-Encoding": "chunked"}),
        ]:
            with self.subTest(headers=headers), self.assertRaises(ValueError):
                list(body_chunks(io.BytesIO(body), headers))

    def test_atomic_state_keeps_one_file_without_backup_copies(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "state.json"
            atomic_json(target, {"text": "old"})
            atomic_json(target, {"text": "new"})
            self.assertEqual(json.loads(target.read_text()), {"text": "new"})
            self.assertEqual(list(Path(directory).iterdir()), [target])
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
