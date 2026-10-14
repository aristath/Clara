"""Explicit live B60 qualification. Runs real model inference, never imported by unit tests."""

import fcntl
import json
import socket
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BASE = "http://127.0.0.1:8897"
SCHEMA = {
    "type": "object",
    "properties": {
        "reason": {"type": "string", "maxLength": 240},
        "decision": {"type": "string", "enum": ["yes", "no", "unknown"]},
    },
    "required": ["reason", "decision"],
    "additionalProperties": False,
}


def request(data=None, path="/generate"):
    encoded = json.dumps(data).encode() if data is not None else None
    req = Request(BASE + path, data=encoded, headers={"Content-Type": "application/json"})
    try:
        with urlopen(req, timeout=120) as response:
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
        ("Evidence: The package was delivered. Question: Was it delivered?", "yes"),
        ("Evidence: The package has not been delivered. Question: Was it delivered?", "no"),
        ("Evidence: The package was dispatched. Question: Was it delivered?", "unknown"),
        ("Evidence: There are 3 red balls and 2 blue balls. Question: Are there 5 balls?", "yes"),
        ("Evidence: There are 3 red balls and 2 blue balls. Question: Are there 6 balls?", "no"),
        ("Evidence: A meeting is on Tuesday. Question: Does it start before noon?", "unknown"),
        ("Στοιχεία: Το κατάστημα είναι κλειστό σήμερα. Ερώτηση: Είναι ανοιχτό σήμερα;", "no"),  # noqa: RUF001
        ("Στοιχεία: Η παραγγελία παραδόθηκε. Ερώτηση: Παραδόθηκε η παραγγελία;", "yes"),  # noqa: RUF001
    ]
    elapsed = []
    for prompt, expected in cases:
        status, result = request(
            {
                "system_prompt": (
                    "First briefly explain what the evidence establishes, then decide. "
                    "Use yes when supported, no when contradicted, unknown when not determined. "
                    "Do not treat missing evidence as a negative answer."
                ),
                "prompt": prompt,
                "json_schema": SCHEMA,
                "max_tokens": 128,
            }
        )
        assert status == 200, result
        assert result["output"]["decision"] == expected, (prompt, result)
        elapsed.append(result["elapsed_ms"])
        print(
            json.dumps(
                {"expected": expected, "output": result["output"], "elapsed_ms": elapsed[-1]}
            ),
            flush=True,
        )
    status, result = request(
        {"prompt": "Return exactly READY", "output_type": "text", "max_tokens": 16}
    )
    assert status == 200 and result["output"] == "READY", result
    status, _ = request({"prompt": "Choose yes.", "json_schema": SCHEMA, "max_tokens": 1})
    assert status == 502, "Truncated output must fail"
    idle()
    paths = [
        Path.home() / "qwen3-tts-b60/gpu.lock",
        Path.home() / "minimax-h3-b60/runtime/locks/0000:0e:00.0.lock",
    ]
    for path in paths:
        with path.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            status, _ = request({"prompt": "Return a decision."})
            assert status == 409, f"Busy GPU must reject inference: {path}"
    status, _ = request({"prompt": "x", "json_schema": {"$ref": "https://example.com/schema"}})
    assert status == 422, "External schema references must be rejected before inference"
    status, _ = request({"prompt": "不" * 47000, "max_tokens": 64})
    assert status == 502, "Context overflow must fail without silently removing evidence"
    idle()
    payload = json.dumps(
        {"prompt": "Write a very long story.", "output_type": "text", "max_tokens": 4096}
    ).encode()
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
    status, result = request(
        {"prompt": "Return exactly RECOVERED", "output_type": "text", "max_tokens": 16}
    )
    assert status == 200 and result["output"] == "RECOVERED", result
    idle()
    print(
        json.dumps(
            {
                "ok": True,
                "decision_cases": len(cases),
                "cold_ms": elapsed[0],
                "warm_ms": elapsed[1:],
            }
        )
    )


if __name__ == "__main__":
    main()
