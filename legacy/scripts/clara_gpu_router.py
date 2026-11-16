"""Synchronous media clients; the inference router owns GPU admission and cleanup."""

import http.client
import json
import socket
import threading
from contextlib import suppress
from urllib.parse import urlsplit

from clara_config import CONFIG

ROUTER = CONFIG["services"]["gpuRouterUrl"].rstrip("/")


def run_media(worker, payload, cancelled, timeout=10800):
    if not ROUTER:
        raise RuntimeError("GPU router URL is not configured in data/runtime.json")
    url = urlsplit(ROUTER)
    if url.scheme != "http":
        raise RuntimeError("GPU router must use the local HTTP endpoint")
    connection = http.client.HTTPConnection(url.hostname, url.port, timeout=timeout)
    finished = threading.Event()

    def watch():
        while not finished.wait(0.1):
            if cancelled.is_set():
                sock = connection.sock
                if sock:
                    with suppress(OSError):
                        sock.shutdown(socket.SHUT_RDWR)
                return

    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    try:
        if cancelled.is_set():
            raise InterruptedError("Media generation cancelled")
        connection.connect()
        # Cancellation can precede connect: do not submit an abandoned job.
        if cancelled.is_set():
            raise InterruptedError("Media generation cancelled")
        connection.request(
            "POST",
            url.path + "/api/gpu/run/" + worker,
            body=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        response = connection.getresponse()
        raw = response.read(512 * 1024 * 1024 + 1)
        if len(raw) > 512 * 1024 * 1024:
            raise RuntimeError("GPU router response exceeds limit")
        if response.status != 200:
            raise RuntimeError(
                f"GPU handoff failed (HTTP {response.status}): "
                f"{raw.decode(errors='replace')[:2000]}"
            )
        return json.loads(raw)
    except (OSError, http.client.HTTPException) as error:
        if cancelled.is_set():
            raise InterruptedError("Media generation cancelled") from error
        raise RuntimeError("GPU router connection failed; job was not replayed") from error
    finally:
        finished.set()
        connection.close()
        watcher.join()
