"""Explicit live B60 qualification. Runs real model inference, never imported by unit tests."""

import fcntl
import json
import socket
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BASE = "http://127.0.0.1:8897"


def request(data=None, path="/generate"):
    encoded = json.dumps(data).encode() if data is not None else None
    req = Request(BASE + path, data=encoded, headers={"Content-Type": "application/json"})
    try:
        with urlopen(req, timeout=None) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        return error.code, json.load(error)


def idle():
    status, result = request({}, path="/release")
    assert status == 200 and result.get("resident") is False, result
    for _ in range(200):
        status, state = request(path="/health")
        assert status == 200
        if not state["resident"] and not state["busy"]:
            return
        time.sleep(0.1)
    raise AssertionError("Native worker did not release the GPU")


def main():
    cases = [
        (
            "Reply with exactly this sentence: These paragraphs describe the same event.",
            "These paragraphs describe the same event.",
        ),
        (
            "Return exactly these two CSV lines, without markdown:\nname,score\nAlex,7",
            "name,score\nAlex,7",
        ),
        (
            'Repeat exactly the following text, including the incomplete brace: {"unfinished":',
            '{"unfinished":',
        ),
    ]
    elapsed = []
    for prompt, expected in cases:
        status, result = request({"prompt": prompt, "max_tokens": 64, "temperature": 0})
        assert status == 200, result
        assert result["output"].strip() == expected, result
        elapsed.append(result["elapsed_ms"])
        print(json.dumps(result), flush=True)
    status, result = request(
        {"prompt": "Write a long story about a forest.", "max_tokens": 1, "temperature": 0}
    )
    assert status == 200 and result["finish_reason"] == "length", result
    assert isinstance(result["output"], str), result
    idle()
    paths = [
        Path.home() / "qwen3-tts-b60/gpu.lock",
        Path.home() / "minimax-h3-b60/runtime/locks/0000:0e:00.0.lock",
    ]
    for path in paths:
        with path.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            status, _ = request({"prompt": "Return anything."})
            assert status == 409, f"Busy GPU must reject inference: {path}"
    status, _ = request({"prompt": "不" * 262145, "max_tokens": 64})
    assert status == 502, "Context overflow must fail without silently removing evidence"
    idle()
    payload = json.dumps({"prompt": "Write a very long story.", "max_tokens": 4096}).encode()
    connection = socket.create_connection(("127.0.0.1", 8897))
    connection.sendall(
        b"POST /generate HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n"
        + f"Content-Length: {len(payload)}\r\n\r\n".encode()
        + payload
    )
    time.sleep(0.3)
    connection.close()
    for _ in range(100):
        _, state = request(path="/health")
        if not state["resident"] and not state["busy"]:
            break
        time.sleep(0.1)
    else:
        raise AssertionError("Disconnected request did not stop inference and free the GPU")
    for path in paths:
        with path.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    status, result = request({"prompt": "Return exactly RECOVERED", "max_tokens": 16})
    assert status == 200 and result["output"] == "RECOVERED", result
    idle()
    print(
        json.dumps(
            {
                "ok": True,
                "free_form_cases": len(cases),
                "cold_ms": elapsed[0],
                "warm_ms": elapsed[1:],
            }
        )
    )


if __name__ == "__main__":
    main()
