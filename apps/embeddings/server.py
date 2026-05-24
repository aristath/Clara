#!/usr/bin/env python3
"""OpenAI-compatible OpenVINO embeddings server for Clara."""

from __future__ import annotations

import argparse
import base64
import json
import struct
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from typing import Any

MODEL_ID = "ibm-granite/granite-embedding-311m-multilingual-r2"
MODEL_NAME = "granite-embedding-311m-multilingual-r2-openvino-gpu"
MODEL_ROOT = Path("/home/aristath/.clara-embeddings/hf-openvino/models--ibm-granite--granite-embedding-311m-multilingual-r2")
DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8091
DEFAULT_DEVICE = "GPU"
MAX_TOKENS = 2048
DIMENSIONS = 768
SUPPORTED_ENCODING_FORMATS = {"float", "base64"}


class EmbeddingRuntime:
    def __init__(self, device: str) -> None:
        import numpy as np
        import openvino as ov
        from tokenizers import Tokenizer

        ref = (MODEL_ROOT / "refs/main").read_text(encoding="utf-8").strip()
        self.model_dir = MODEL_ROOT / "snapshots" / ref
        self.xml = self.model_dir / "openvino/openvino_model_qint8_quantized.xml"
        self.tokenizer = Tokenizer.from_file(str(self.model_dir / "tokenizer.json"))
        self.np = np
        self.core = ov.Core()
        self.device = device
        started = time.perf_counter()
        self.compiled = self.core.compile_model(self.core.read_model(str(self.xml)), device)
        self.input_names = [item.get_any_name() for item in self.compiled.inputs]
        self.load_ms = (time.perf_counter() - started) * 1000
        self.lock = Lock()

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        tokens = self._tokenize(texts)
        inputs = {name: tokens[name] for name in self.input_names if name in tokens}
        with self.lock:
            outputs = self.compiled(inputs)
        hidden = next(self.np.asarray(value, dtype=self.np.float32) for value in outputs.values() if self.np.asarray(value).ndim == 3)
        vectors = hidden[:, 0, :]
        norms = self.np.linalg.norm(vectors, axis=1, keepdims=True)
        vectors = vectors / self.np.maximum(norms, 1e-12)
        return vectors.astype(self.np.float32).tolist()

    def _tokenize(self, texts: list[str]) -> dict[str, Any]:
        encodings = self.tokenizer.encode_batch(texts)
        input_ids: list[list[int]] = []
        attention_mask: list[list[int]] = []
        token_type_ids: list[list[int]] = []
        for encoding in encodings:
            input_ids.append(encoding.ids[:MAX_TOKENS])
            attention_mask.append(encoding.attention_mask[:MAX_TOKENS])
            token_type_ids.append(encoding.type_ids[:MAX_TOKENS])
        width = max(len(row) for row in input_ids)
        return {
            "input_ids": self._pad(input_ids, width, 0),
            "attention_mask": self._pad(attention_mask, width, 0),
            "token_type_ids": self._pad(token_type_ids, width, 0),
        }

    def _pad(self, rows: list[list[int]], width: int, fill: int) -> Any:
        return self.np.asarray([row + [fill] * (width - len(row)) for row in rows], dtype=self.np.int64)


def normalize_input(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [str(item) for item in value]
    if value is None:
        return []
    raise ValueError("input must be a string or array of strings")


def requested_encoding_format(payload: dict[str, Any]) -> str:
    raw = payload.get("encoding_format")
    if raw is None:
        return "float"
    if not isinstance(raw, str):
        raise ValueError("encoding_format must be a string")
    encoding_format = raw.strip().lower()
    if encoding_format not in SUPPORTED_ENCODING_FORMATS:
        raise ValueError("encoding_format must be 'float' or 'base64'")
    return encoding_format


def encode_embedding(vector: list[float], encoding_format: str) -> list[float] | str:
    if encoding_format == "float":
        return vector
    if encoding_format == "base64":
        packed = b"".join(struct.pack("<f", float(value)) for value in vector)
        return base64.b64encode(packed).decode("ascii")
    raise ValueError("encoding_format must be 'float' or 'base64'")


def embeddings_response(
    *,
    model: str,
    embeddings: list[list[float]],
    encoding_format: str,
    device: str,
    elapsed_ms: float,
) -> dict[str, Any]:
    return {
        "object": "list",
        "model": model,
        "data": [
            {
                "object": "embedding",
                "index": index,
                "embedding": encode_embedding(embedding, encoding_format),
            }
            for index, embedding in enumerate(embeddings)
        ],
        "usage": {
            "prompt_tokens": 0,
            "total_tokens": 0,
        },
        "meta": {
            "backend": "openvino",
            "device": device,
            "elapsed_ms": round(elapsed_ms, 3),
            "encoding_format": encoding_format,
        },
    }


def make_handler(runtime: EmbeddingRuntime):
    class Handler(BaseHTTPRequestHandler):
        server_version = "clara-openvino-embeddings/1.1"

        def do_GET(self) -> None:
            if self.path == "/health":
                self.write_json(HTTPStatus.OK, {
                    "status": "ok",
                    "model": MODEL_ID,
                    "device": runtime.device,
                    "dimensions": DIMENSIONS,
                    "load_ms": round(runtime.load_ms, 3),
                })
                return
            if self.path == "/v1/models":
                self.write_json(HTTPStatus.OK, {
                    "object": "list",
                    "data": [{
                        "id": MODEL_ID,
                        "object": "model",
                        "created": 0,
                        "owned_by": "clara",
                        "meta": {
                            "n_embd": DIMENSIONS,
                            "backend": "openvino",
                            "device": runtime.device,
                            "xml": runtime.xml.name,
                        },
                    }],
                    "models": [{
                        "name": MODEL_NAME,
                        "model": MODEL_ID,
                        "details": {
                            "format": "openvino",
                            "quantization_level": "qint8",
                        },
                    }],
                })
                return
            self.write_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

        def do_POST(self) -> None:
            if self.path not in {"/v1/embeddings", "/embeddings"}:
                self.write_json(HTTPStatus.NOT_FOUND, {"error": "not found"})
                return
            try:
                payload = self.read_json()
                texts = normalize_input(payload.get("input"))
                encoding_format = requested_encoding_format(payload)
                started = time.perf_counter()
                embeddings = runtime.embed(texts)
                elapsed_ms = (time.perf_counter() - started) * 1000
                self.write_json(HTTPStatus.OK, embeddings_response(
                    model=payload.get("model") or MODEL_ID,
                    embeddings=embeddings,
                    encoding_format=encoding_format,
                    device=runtime.device,
                    elapsed_ms=elapsed_ms,
                ))
            except ValueError as exc:
                self.write_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            except Exception as exc:
                self.write_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

        def log_message(self, fmt: str, *args: Any) -> None:
            print(f"{self.log_date_time_string()} {self.address_string()} {fmt % args}", flush=True)

        def read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0:
                return {}
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("request body must be a JSON object")
            return payload

        def write_json(self, status: HTTPStatus, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--device", default=DEFAULT_DEVICE)
    args = parser.parse_args()

    runtime = EmbeddingRuntime(args.device)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(runtime))
    print(
        json.dumps({
            "status": "ready",
            "host": args.host,
            "port": args.port,
            "model": MODEL_ID,
            "device": runtime.device,
            "load_ms": round(runtime.load_ms, 3),
        }),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
