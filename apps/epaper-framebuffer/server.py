#!/usr/bin/env python3
"""HTTP framebuffer adapter for the Waveshare 4inch e-Paper HAT+ (E)."""

from __future__ import annotations

import json
import os
import threading
from io import BytesIO
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from PIL import Image

FRAMEBUFFER_WIDTH = 400
FRAMEBUFFER_HEIGHT = 600
FRAMEBUFFER_BYTES = FRAMEBUFFER_WIDTH * FRAMEBUFFER_HEIGHT

PALETTE: dict[int, tuple[int, int, int]] = {
    0: (0, 0, 0),
    1: (255, 255, 255),
    2: (0, 255, 0),
    3: (0, 0, 255),
    4: (255, 0, 0),
    5: (255, 255, 0),
}

PALETTE_NAMES = {
    0: "black",
    1: "white",
    2: "green",
    3: "blue",
    4: "red",
    5: "yellow",
}

HOST = os.environ.get("CLARA_EPAPER_HOST", "127.0.0.1")
PORT = int(os.environ.get("CLARA_EPAPER_PORT", "2748"))


def framebuffer_to_image(framebuffer: bytes) -> Image.Image:
    if len(framebuffer) != FRAMEBUFFER_BYTES:
        raise ValueError(f"framebuffer must be exactly {FRAMEBUFFER_BYTES} bytes")

    invalid = sorted(set(framebuffer) - set(PALETTE))
    if invalid:
        raise ValueError(f"framebuffer contains invalid palette values: {invalid}")

    image = Image.frombytes("P", (FRAMEBUFFER_WIDTH, FRAMEBUFFER_HEIGHT), framebuffer)
    palette: list[int] = []
    for index in range(256):
        palette.extend(PALETTE.get(index, (0, 0, 0)))
    image.putpalette(palette)
    return image.convert("RGB")


def image_bytes_to_image(data: bytes) -> Image.Image:
    try:
        with Image.open(BytesIO(data)) as image:
            image.load()
            converted = image.convert("RGB")
    except Exception as exc:
        raise ValueError(f"invalid image: {exc}") from exc

    if converted.size not in (
        (FRAMEBUFFER_WIDTH, FRAMEBUFFER_HEIGHT),
        (FRAMEBUFFER_HEIGHT, FRAMEBUFFER_WIDTH),
    ):
        raise ValueError(
            "image dimensions must be "
            f"{FRAMEBUFFER_WIDTH}x{FRAMEBUFFER_HEIGHT} or "
            f"{FRAMEBUFFER_HEIGHT}x{FRAMEBUFFER_WIDTH}"
        )
    return converted.copy()


class EPaperDisplay:
    def __init__(self) -> None:
        from waveshare_epd import epd4in0e

        self.driver_module = epd4in0e
        self.lock = threading.Lock()

    def show_framebuffer(self, framebuffer: bytes) -> None:
        image = framebuffer_to_image(framebuffer)
        self.show_image(image)

    def show_image(self, image: Image.Image) -> None:
        with self.lock:
            epd = self.driver_module.EPD()
            epd.init()
            epd.display(epd.getbuffer(image))
            epd.sleep()

    def clear(self) -> None:
        with self.lock:
            epd = self.driver_module.EPD()
            epd.init()
            epd.Clear()
            epd.sleep()


display: EPaperDisplay | None = None


def get_display() -> EPaperDisplay:
    global display
    if display is None:
        display = EPaperDisplay()
    return display


class Handler(BaseHTTPRequestHandler):
    server_version = "clara-epaper/1"

    def do_GET(self) -> None:
        if self.path == "/health":
            self.write_json(HTTPStatus.OK, {
                "ok": True,
                "width": FRAMEBUFFER_WIDTH,
                "height": FRAMEBUFFER_HEIGHT,
                "bytes": FRAMEBUFFER_BYTES,
                "format": "uint8-palette-index",
                "palette": PALETTE_NAMES,
            })
            return
        self.write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "not found"})

    def do_POST(self) -> None:
        if self.path == "/framebuffer":
            self.handle_framebuffer()
            return
        if self.path == "/image":
            self.handle_image()
            return
        if self.path == "/clear":
            self.handle_clear()
            return
        self.write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "not found"})

    def handle_framebuffer(self) -> None:
        content_length = self.headers.get("Content-Length")
        if content_length is None:
            self.write_json(HTTPStatus.LENGTH_REQUIRED, {"ok": False, "error": "Content-Length is required"})
            return

        try:
            length = int(content_length)
        except ValueError:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Content-Length must be an integer"})
            return

        if length != FRAMEBUFFER_BYTES:
            self.write_json(
                HTTPStatus.BAD_REQUEST,
                {"ok": False, "error": f"framebuffer must be exactly {FRAMEBUFFER_BYTES} bytes"},
            )
            return

        framebuffer = self.rfile.read(FRAMEBUFFER_BYTES)
        try:
            get_display().show_framebuffer(framebuffer)
        except ValueError as exc:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return
        except Exception as exc:
            self.write_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})
            return
        self.write_json(HTTPStatus.OK, {"ok": True})

    def handle_image(self) -> None:
        content_length = self.headers.get("Content-Length")
        if content_length is None:
            self.write_json(HTTPStatus.LENGTH_REQUIRED, {"ok": False, "error": "Content-Length is required"})
            return

        try:
            length = int(content_length)
        except ValueError:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Content-Length must be an integer"})
            return

        data = self.rfile.read(length)
        try:
            image = image_bytes_to_image(data)
            get_display().show_image(image)
        except ValueError as exc:
            self.write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return
        except Exception as exc:
            self.write_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})
            return
        self.write_json(HTTPStatus.OK, {"ok": True})

    def handle_clear(self) -> None:
        try:
            get_display().clear()
        except Exception as exc:
            self.write_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})
            return
        self.write_json(HTTPStatus.OK, {"ok": True})

    def write_json(self, status: HTTPStatus, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: Any) -> None:
        print(f"{self.address_string()} - {format % args}", flush=True)


def main() -> int:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"clara-epaper listening on http://{HOST}:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
