#!/usr/bin/env python3
"""Render assistant activity events on a Pimoroni Unicorn HAT.

The assistant core exposes a generic SSE stream at /api/activity/stream.
This daemon subscribes to that stream and owns the hardware-specific rendering.

Brightness defaults to the lowest non-zero global brightness: 1/255. Set
UNICORN_DEBUG_BRIGHTNESS while debugging hardware visibility, then remove it.
"""

from __future__ import annotations

import json
import os
import queue
import random
import signal
import subprocess
import sys
import threading
import time
import math
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

CLARA_ACTIVITY_URL = os.environ.get(
    "UNICORN_CLARA_URL",
    "http://127.0.0.1:3000/api/activity/stream",
)
SERVICE_AUTH_PATH = Path.home() / ".clara" / "shared" / "service-auth.json"
SERVICE_TOKEN_HEADER = "x-clara-service-token"
DRIVER_MODE = os.environ.get("UNICORN_DRIVER", "auto").strip().lower()
FRAME_RATE = 20.0
TOKEN_TTL_SECONDS = 2.0
RECONNECT_SECONDS = 2.0
MIN_VISIBLE_BRIGHTNESS = 1.0 / 255.0
MAX_DEBUG_BRIGHTNESS = 0.2
OFF_BRIGHTNESS = 0.0
VISIBLE_BRIGHTNESS = max(
    MIN_VISIBLE_BRIGHTNESS,
    min(MAX_DEBUG_BRIGHTNESS, float(os.environ.get("UNICORN_DEBUG_BRIGHTNESS", MIN_VISIBLE_BRIGHTNESS))),
)

Color = tuple[int, int, int]
Pixel = tuple[int, int]

COLORS: dict[str, Color] = {
    # At brightness 1/255, Unicorn HAT HD truncates channel * brightness to
    # uint8. Any non-zero visible channel must therefore be 255, which becomes
    # the lowest visible hardware step: 1.
    "reasoning": (255, 0, 255),
    "content": (0, 255, 255),
    "task": (255, 255, 0),
    "tool": (255, 255, 255),
    "prefill": (0, 0, 255),
    "success": (0, 255, 0),
    "error": (255, 0, 0),
    "idle": (0, 255, 0),
}

HEARTBEAT_STALE_SECONDS = 12.0


@dataclass
class PixelLease:
    color: Color
    expires_at: float
    started_at: float
    effect: str = "solid"


def center_pixels(width: int, height: int) -> list[Pixel]:
    if width <= 0 or height <= 0:
        return []
    left = (width - 1) // 2
    right = width // 2
    top = (height - 1) // 2
    bottom = height // 2
    pixels = [(left, top), (right, top), (left, bottom), (right, bottom)]
    result: list[Pixel] = []
    for pixel in pixels:
        if pixel not in result:
            result.append(pixel)
    return result


class TokenPixelAllocator:
    def __init__(self, width: int, height: int, ttl_seconds: float = TOKEN_TTL_SECONDS) -> None:
        self.width = width
        self.height = height
        self.ttl_seconds = ttl_seconds
        self.leases: dict[Pixel, PixelLease] = {}

    def release_expired(self, now: float) -> None:
        expired = [pixel for pixel, lease in self.leases.items() if lease.expires_at <= now]
        for pixel in expired:
            del self.leases[pixel]

    def allocate(self, count: int, color: Color, now: float | None = None) -> int:
        now = time.monotonic() if now is None else now
        self.release_expired(now)
        if count <= 0:
            return 0

        occupied = set(self.leases)
        available = [
            (x, y)
            for y in range(self.height)
            for x in range(self.width)
            if (x, y) not in occupied
        ]
        if not available:
            return 0

        chosen = random.sample(available, min(count, len(available)))
        expires_at = now + self.ttl_seconds
        for pixel in chosen:
            self.leases[pixel] = PixelLease(color=color, expires_at=expires_at, started_at=now)
        return len(chosen)

    def reserve(self, pixels: Iterable[Pixel], color: Color, now: float | None = None, effect: str = "solid") -> int:
        now = time.monotonic() if now is None else now
        self.release_expired(now)
        count = 0
        expires_at = now + self.ttl_seconds
        for x, y in pixels:
            if x < 0 or y < 0 or x >= self.width or y >= self.height:
                continue
            self.leases[(x, y)] = PixelLease(color=color, expires_at=expires_at, started_at=now, effect=effect)
            count += 1
        return count

    def active_pixels(self, now: float | None = None) -> dict[Pixel, Color]:
        now = time.monotonic() if now is None else now
        self.release_expired(now)
        return {pixel: render_lease(lease, now) for pixel, lease in self.leases.items()}


def render_lease(lease: PixelLease, now: float) -> Color:
    if lease.effect != "breath":
        return lease.color
    lifetime = max(0.001, lease.expires_at - lease.started_at)
    progress = min(1.0, max(0.0, (now - lease.started_at) / lifetime))
    # One smooth pulse: off -> full -> off across the lease lifetime.
    scale = math.sin(math.pi * progress)
    return scale_color(lease.color, scale)


def scale_color(color: Color, scale: float) -> Color:
    return tuple(max(0, min(255, round(channel * scale))) for channel in color)  # type: ignore[return-value]


class UnicornDriver:
    width: int
    height: int
    name: str

    def brightness(self, value: float) -> None:
        raise NotImplementedError

    def clear(self) -> None:
        raise NotImplementedError

    def set_pixel(self, x: int, y: int, color: Color) -> None:
        raise NotImplementedError

    def show(self) -> None:
        raise NotImplementedError

    def off(self) -> None:
        self.brightness(OFF_BRIGHTNESS)
        self.clear()
        self.show()


class PimoroniDriver(UnicornDriver):
    def __init__(self, module: Any, name: str, fallback_shape: tuple[int, int]) -> None:
        self.module = module
        self.name = name
        self.width, self.height = self._shape(fallback_shape)
        if hasattr(module, "set_layout") and hasattr(module, "AUTO"):
            module.set_layout(module.AUTO)
        if hasattr(module, "rotation"):
            module.rotation(0)
        self.brightness(VISIBLE_BRIGHTNESS)
        self.clear()
        self.show()

    def _shape(self, fallback: tuple[int, int]) -> tuple[int, int]:
        try:
            shape = self.module.get_shape()
            if isinstance(shape, tuple) and len(shape) == 2:
                return int(shape[0]), int(shape[1])
        except Exception:
            pass
        return fallback

    def brightness(self, value: float) -> None:
        self.module.brightness(value)

    def clear(self) -> None:
        self.module.clear()

    def set_pixel(self, x: int, y: int, color: Color) -> None:
        self.module.set_pixel(x, y, color[0], color[1], color[2])

    def show(self) -> None:
        self.module.show()

    def off(self) -> None:
        if hasattr(self.module, "off"):
            self.module.off()
        else:
            super().off()


class SimDriver(UnicornDriver):
    def __init__(self, width: int = 8, height: int = 8) -> None:
        self.width = width
        self.height = height
        self.name = "sim"
        self._pixels: dict[Pixel, Color] = {}
        self._last_log = 0.0
        self._brightness = OFF_BRIGHTNESS

    def brightness(self, value: float) -> None:
        self._brightness = value

    def clear(self) -> None:
        self._pixels.clear()

    def set_pixel(self, x: int, y: int, color: Color) -> None:
        self._pixels[(x, y)] = color

    def show(self) -> None:
        now = time.monotonic()
        if now - self._last_log >= 2.0:
            self._last_log = now
            print(
                f"[unicorn-sim] lit={len(self._pixels)} brightness={self._brightness:.6f}",
                flush=True,
            )


def load_driver(mode: str = DRIVER_MODE) -> UnicornDriver:
    if mode not in {"auto", "classic", "hd", "sim"}:
        print(f"Unknown UNICORN_DRIVER={mode!r}; falling back to auto", file=sys.stderr)
        mode = "auto"

    attempts: list[tuple[str, str, tuple[int, int]]] = []
    prefer_classic = mode == "classic" or (mode == "auto" and attached_hat_product() == "Unicorn HAT")
    if mode in {"auto", "classic"} and prefer_classic:
        attempts.append(("unicornhat", "unicornhat", (8, 8)))
    if mode in {"auto", "hd"}:
        attempts.append(("unicornhathd", "unicornhat-hd", (16, 16)))
    if mode in {"auto", "classic"} and not prefer_classic:
        attempts.append(("unicornhat", "unicornhat", (8, 8)))

    if mode != "sim":
        for module_name, driver_name, fallback_shape in attempts:
            if module_name == "unicornhat" and not probe_import(module_name):
                print(f"Skipping {module_name}: import probe failed", file=sys.stderr)
                continue
            try:
                module = __import__(module_name)
                return PimoroniDriver(module, driver_name, fallback_shape)
            except Exception as exc:
                print(f"Could not load {module_name}: {type(exc).__name__}: {exc}", file=sys.stderr)

    return SimDriver()


def attached_hat_product() -> str:
    for path in (
        Path("/proc/device-tree/hat/product"),
        Path("/sys/firmware/devicetree/base/hat/product"),
    ):
        try:
            return path.read_bytes().replace(b"\0", b"").decode("utf-8", "replace").strip()
        except OSError:
            pass
    return ""


def probe_import(module_name: str) -> bool:
    """Probe risky hardware imports in a child process.

    The classic unicornhat/rpi_ws281x stack can terminate the interpreter
    during import on unsupported Pi revisions. A child-process probe keeps
    auto-detect from killing the daemon before it can fall back to the HD
    driver or simulator.
    """

    probe = subprocess.run(
        [sys.executable, "-c", f"import {module_name}"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        timeout=5,
    )
    if probe.returncode == 0:
        return True
    detail = probe.stderr.strip().splitlines()[-1:] or [f"exit {probe.returncode}"]
    print(f"{module_name} import probe failed: {detail[0]}", file=sys.stderr)
    return False


def stream_url(base_url: str, last_seq: int) -> str:
    if last_seq <= 0:
        return base_url
    parts = urllib.parse.urlsplit(base_url)
    query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    query = [(key, value) for key, value in query if key != "since"]
    query.append(("since", str(last_seq)))
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query)))


def service_auth_token() -> str:
    try:
        parsed = json.loads(SERVICE_AUTH_PATH.read_text())
        token = parsed.get("token", "")
        if isinstance(token, str) and token.strip():
            return token.strip()
    except Exception:
        pass
    raise RuntimeError(f"Missing service auth token at {SERVICE_AUTH_PATH}")


def parse_sse(lines: Iterable[str]) -> Iterable[dict[str, Any]]:
    data_lines: list[str] = []
    event_id = ""

    for raw_line in lines:
        line = raw_line.rstrip("\r\n")
        if line == "":
            if data_lines:
                raw_data = "\n".join(data_lines)
                data_lines = []
                try:
                    payload = json.loads(raw_data)
                    if event_id and "seq" not in payload:
                        payload["seq"] = int(event_id)
                    yield payload
                except Exception as exc:
                    print(f"Skipping invalid SSE payload: {exc}", file=sys.stderr)
            continue
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        value = value[1:] if value.startswith(" ") else value
        if field == "id":
            event_id = value
        elif field == "data":
            data_lines.append(value)


class ActivityClient(threading.Thread):
    def __init__(self, url: str, output: "queue.Queue[dict[str, Any]]", stop: threading.Event) -> None:
        super().__init__(daemon=True)
        self.url = url
        self.output = output
        self.stop = stop
        self.last_seq = 0

    def run(self) -> None:
        while not self.stop.is_set():
            try:
                url = stream_url(self.url, self.last_seq)
                request = urllib.request.Request(
                    url,
                    headers={
                        "Accept": "text/event-stream",
                        SERVICE_TOKEN_HEADER: service_auth_token(),
                    },
                )
                with urllib.request.urlopen(request, timeout=30) as response:
                    for payload in parse_sse(line.decode("utf-8", "replace") for line in response):
                        if self.stop.is_set():
                            return
                        seq = payload.get("seq")
                        if isinstance(seq, int):
                            self.last_seq = max(self.last_seq, seq)
                        self.output.put(payload)
            except (urllib.error.URLError, TimeoutError, OSError, RuntimeError) as exc:
                if not self.stop.is_set():
                    print(f"Activity stream disconnected: {exc}; reconnecting", file=sys.stderr)
                    self.stop.wait(RECONNECT_SECONDS)


class Renderer:
    def __init__(self, driver: UnicornDriver) -> None:
        self.driver = driver
        self.allocator = TokenPixelAllocator(driver.width, driver.height)
        self.status = "idle"
        self.status_until = 0.0
        self.status_index = 0
        self.last_heartbeat_at = 0.0

    def handle(self, envelope: dict[str, Any]) -> None:
        event = envelope.get("event")
        if not isinstance(event, dict):
            event = envelope
        event_type = str(event.get("type", ""))

        if event_type == "llm.token":
            channel = str(event.get("channel", "content"))
            self.allocator.allocate(1, COLORS.get(channel, COLORS["content"]))
        elif event_type == "task.step.token":
            self.allocator.allocate(1, COLORS["task"])
        elif event_type in {"chat.started", "llm.request.started"}:
            self.set_status("prefill")
        elif event_type == "llm.first_token":
            self.set_status("idle")
        elif event_type == "tool.call.started":
            self.set_status("tool", duration=1.0)
            self.allocator.allocate(1, COLORS["tool"])
        elif event_type in {"chat.finished", "task.finished"}:
            self.set_status("success", duration=1.5)
        elif event_type in {"chat.failed", "task.failed", "task.error"}:
            self.set_status("error", duration=2.0)
            self.allocator.allocate(1, COLORS["error"])
        elif event_type == "system.heartbeat":
            self.last_heartbeat_at = time.monotonic()
        elif event_type == "system.started":
            self.set_status("success", duration=1.0)
        elif event_type == "task.started":
            self.set_status("prefill")

    def set_status(self, status: str, duration: float = 0.0) -> None:
        self.status = status
        self.status_until = time.monotonic() + duration if duration > 0 else 0.0

    def render(self) -> None:
        now = time.monotonic()
        if self.status_until and now >= self.status_until:
            self.status = "idle"
            self.status_until = 0.0

        pixels = self.allocator.active_pixels(now)
        for pixel, color in self.heartbeat_layer(now).items():
            pixels.setdefault(pixel, color)
        status_pixel = self.status_pixel(now, set(pixels))
        if status_pixel is not None:
            pixel, color = status_pixel
            pixels[pixel] = color

        self.driver.brightness(VISIBLE_BRIGHTNESS)
        self.driver.clear()
        for (x, y), color in pixels.items():
            self.driver.set_pixel(x, y, color)
        self.driver.show()

    def status_pixel(self, now: float, occupied: set[Pixel]) -> tuple[Pixel, Color] | None:
        if self.status == "idle":
            return None
        else:
            color = COLORS.get(self.status, COLORS["idle"])

        fixed = self.status_anchor(self.status)
        if fixed and fixed not in occupied:
            return fixed, color

        total = self.driver.width * self.driver.height
        if total <= 0:
            return None
        self.status_index = (self.status_index + 1) % total
        for offset in range(total):
            idx = (self.status_index + offset) % total
            pixel = (idx % self.driver.width, idx // self.driver.width)
            if pixel not in occupied:
                return pixel, color
        return None

    def heartbeat_pixels(self) -> list[Pixel]:
        if self.driver.width <= 8 and self.driver.height <= 8:
            return center_pixels(self.driver.width, self.driver.height)
        centers = center_pixels(self.driver.width, self.driver.height)
        return centers[:1]

    def heartbeat_layer(self, now: float) -> dict[Pixel, Color]:
        if not self.last_heartbeat_at or now - self.last_heartbeat_at > HEARTBEAT_STALE_SECONDS:
            return {}
        # Continuous slow breathing while fresh heartbeats keep arriving.
        phase = (math.sin(now * math.tau / 3.0) + 1.0) / 2.0
        # Keep a low floor so it does not disappear into timing gaps.
        scale = 0.18 + 0.82 * phase
        color = scale_color(COLORS["idle"], scale)
        return {pixel: color for pixel in self.heartbeat_pixels()}

    def status_anchor(self, status: str) -> Pixel | None:
        if self.driver.width > 8 or self.driver.height > 8:
            return None
        anchors: dict[str, Pixel] = {
            "prefill": (0, 0),
            "tool": (self.driver.width - 1, 0),
            "success": (self.driver.width - 1, self.driver.height - 1),
            "error": (0, self.driver.height - 1),
        }
        return anchors.get(status)


def drain_events(events: "queue.Queue[dict[str, Any]]", renderer: Renderer, limit: int = 1000) -> None:
    for _ in range(limit):
        try:
            renderer.handle(events.get_nowait())
        except queue.Empty:
            return


def main() -> int:
    stop = threading.Event()
    events: "queue.Queue[dict[str, Any]]" = queue.Queue()
    driver = load_driver()
    renderer = Renderer(driver)
    client = ActivityClient(CLARA_ACTIVITY_URL, events, stop)

    def request_stop(_signum: int, _frame: Any) -> None:
        stop.set()

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)

    print(
        f"Unicorn status daemon using driver={driver.name} "
        f"shape={driver.width}x{driver.height} brightness={VISIBLE_BRIGHTNESS:.6f}",
        flush=True,
    )
    client.start()

    frame_sleep = 1.0 / FRAME_RATE
    try:
        while not stop.is_set():
            drain_events(events, renderer)
            renderer.render()
            stop.wait(frame_sleep)
    finally:
        driver.off()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
