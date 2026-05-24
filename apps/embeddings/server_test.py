import base64
import struct
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import server


class EncodingFormatTest(unittest.TestCase):
    def test_defaults_to_float_response_format(self):
        self.assertEqual(server.requested_encoding_format({}), "float")

    def test_accepts_float_response_format(self):
        self.assertEqual(server.requested_encoding_format({"encoding_format": "float"}), "float")

    def test_accepts_base64_response_format(self):
        self.assertEqual(server.requested_encoding_format({"encoding_format": "base64"}), "base64")

    def test_rejects_unsupported_response_format(self):
        with self.assertRaisesRegex(ValueError, "encoding_format"):
            server.requested_encoding_format({"encoding_format": "bytes"})

    def test_returns_float_vectors_for_float_format(self):
        vector = [0.25, -0.5, 1.0]

        self.assertEqual(server.encode_embedding(vector, "float"), vector)

    def test_returns_little_endian_float32_base64_for_base64_format(self):
        vector = [0.25, -0.5, 1.0]

        encoded = server.encode_embedding(vector, "base64")

        self.assertIsInstance(encoded, str)
        decoded = base64.b64decode(encoded)
        self.assertEqual(len(decoded), len(vector) * 4)
        self.assertEqual(struct.unpack("<fff", decoded), (0.25, -0.5, 1.0))

    def test_embedding_response_honors_base64_format(self):
        response = server.embeddings_response(
            model="test-model",
            embeddings=[[0.25, -0.5]],
            encoding_format="base64",
            device="GPU",
            elapsed_ms=1.2345,
        )

        embedding = response["data"][0]["embedding"]
        self.assertIsInstance(embedding, str)
        self.assertEqual(struct.unpack("<ff", base64.b64decode(embedding)), (0.25, -0.5))
        self.assertEqual(response["meta"]["encoding_format"], "base64")

    def test_embedding_response_honors_float_format(self):
        response = server.embeddings_response(
            model="test-model",
            embeddings=[[0.25, -0.5]],
            encoding_format="float",
            device="GPU",
            elapsed_ms=1.2345,
        )

        self.assertEqual(response["data"][0]["embedding"], [0.25, -0.5])
        self.assertEqual(response["meta"]["encoding_format"], "float")


class InputTest(unittest.TestCase):
    def test_normalizes_string_input(self):
        self.assertEqual(server.normalize_input("hello"), ["hello"])

    def test_normalizes_array_input_to_strings(self):
        self.assertEqual(server.normalize_input(["hello", 42]), ["hello", "42"])

    def test_rejects_other_input_shapes(self):
        with self.assertRaisesRegex(ValueError, "input"):
            server.normalize_input({"bad": True})


if __name__ == "__main__":
    unittest.main()
