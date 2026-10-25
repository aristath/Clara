"""Small phone-only protocol: chosen outward expressions, never arbitrary commands."""

import json
import math
import os
import tempfile
from pathlib import Path

EXPRESSIONS = {"calm", "happy", "curious", "thoughtful", "playful", "sleepy"}
MODES = {"face", "media", "text", "rest", "gallery"}


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temporary = tempfile.mkstemp(prefix=".display-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def display_command(value):
    if not isinstance(value, dict):
        raise ValueError("Expected a display object")
    allowed = {"mode", "expression", "text", "brightness", "loop", "mime", "nsfw", "asset_id"}
    if set(value) - allowed:
        raise ValueError("Unknown display property")
    result = {"mode": "face", "expression": "calm", "text": "", "loop": True, **value}
    if result["mode"] not in MODES or result["expression"] not in EXPRESSIONS:
        raise ValueError("Unknown display mode or expression")
    if not isinstance(result["text"], str) or len(result["text"].encode()) > 16384:
        raise ValueError("Display text must fit in 16 KiB")
    if type(result["loop"]) is not bool or type(result.get("nsfw", False)) is not bool:
        raise ValueError("loop and nsfw must be booleans")
    brightness = result.get("brightness")
    if "brightness" in result and (
        type(brightness) not in (int, float)
        or not math.isfinite(brightness)
        or not 0 <= brightness <= 1
    ):
        raise ValueError("Brightness must be between 0 and 1")
    if result["mode"] == "media":
        if result.get("mime") not in {
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/gif",
            "video/mp4",
            "video/webm",
        }:
            raise ValueError("Unsupported display media")
        if not isinstance(result.get("asset_id"), str) or not result["asset_id"]:
            raise ValueError("Media requires an asset identity")
    return result


def attention_command(value):
    if not isinstance(value, dict) or set(value) - {
        "message",
        "light",
        "vibrate",
        "sound",
        "link_id",
    }:
        raise ValueError("Unknown attention property")
    result = {"message": "", "light": True, "vibrate": False, "sound": True, **value}
    if not isinstance(result["message"], str) or len(result["message"].encode()) > 16384:
        raise ValueError("Attention message must fit in 16 KiB")
    if any(type(result[key]) is not bool for key in ("light", "vibrate", "sound")):
        raise ValueError("Attention cues must be booleans")
    if "link_id" in result and (
        not isinstance(result["link_id"], str) or not 1 <= len(result["link_id"]) <= 100
    ):
        raise ValueError("Invalid conversation link identity")
    return result


def body_chunks(stream, headers):
    """Bounded PCM/input reader; reject ambiguous lengths and malformed chunk framing."""
    encoding = headers.get("Transfer-Encoding", "").lower()
    length = headers.get("Content-Length")
    if encoding and length is not None:
        raise ValueError("Ambiguous request body")
    if encoding:
        if encoding != "chunked":
            raise ValueError("Unsupported transfer encoding")
        while True:
            line = stream.readline(256)
            if not line.endswith(b"\r\n"):
                raise ValueError("Invalid chunk framing")
            try:
                size = int(line.split(b";", 1)[0].strip(), 16)
            except ValueError as error:
                raise ValueError("Invalid chunk size") from error
            if size < 0:
                raise ValueError("Invalid chunk size")
            if size == 0:
                if stream.readline(256) != b"\r\n":
                    raise ValueError("Trailers are not supported")
                return
            remaining = size
            while remaining:
                data = stream.read(min(remaining, 32768))
                if not data:
                    raise ValueError("Truncated request body")
                remaining -= len(data)
                yield data
            if stream.read(2) != b"\r\n":
                raise ValueError("Invalid chunk terminator")
    else:
        if length is None:
            raise ValueError("Content-Length or chunked encoding is required")
        remaining = int(length)
        if remaining < 0:
            raise ValueError("Invalid content length")
        while remaining:
            data = stream.read(min(remaining, 32768))
            if not data:
                raise ValueError("Truncated request body")
            remaining -= len(data)
            yield data
