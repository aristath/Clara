"""Bounded cache of five safe outward images; no private context or model calls."""

import hashlib
import json
import math
import os
import re
import shutil
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path


def cover_geometry(width, height, image_width, image_height, phase=0):
    """Smoothly wander across both crop axes, with an 8-18% breathing zoom."""
    zoom = 1.13 + 0.05 * math.sin(phase * 0.9)
    scale = max(width / image_width, height / image_height) * zoom
    # Incommensurate, gently modulated curves avoid a repeated oval/straight path.
    # Each axis traverses its whole available crop range without exposing an edge.
    horizontal = 0.5 + 0.5 * math.sin(phase + 0.5 * math.sin(phase * 0.27))
    vertical = 0.5 + 0.5 * math.cos(phase * math.sqrt(0.5) + 0.5 * math.sin(phase * 0.31 + 1.7))
    return (
        scale,
        -(image_width * scale - width) * horizontal,
        -(image_height * scale - height) * vertical,
    )


class Gallery:
    def __init__(self, config, directory):
        self.url = config.get("core_url", "http://172.16.42.2:3000").rstrip("/")
        self.token = config["token"]
        self.directory = Path(directory) / "gallery"
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)

    def request(self, suffix=""):
        request = urllib.request.Request(
            self.url + "/api/display/gallery" + suffix,
            headers={"Authorization": "Bearer " + self.token},
        )
        return urllib.request.urlopen(request, timeout=8)

    def sync(self):
        with self.request() as response:
            raw = response.read(65537)
        if len(raw) > 65536:
            raise ValueError("Invalid gallery manifest")
        items = json.loads(raw).get("items")
        if not isinstance(items, list) or len(items) > 5:
            raise ValueError("Invalid gallery manifest")
        frames = []
        for item in items:
            identity, checksum = item.get("id", ""), item.get("sha256", "")
            if not isinstance(identity, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,180}", identity):
                raise ValueError("Invalid gallery image identity")
            if not isinstance(checksum, str) or not re.fullmatch(r"[a-f0-9]{64}", checksum):
                raise ValueError("Invalid gallery image checksum")
            path = self.directory / (identity + "-" + checksum)
            if not path.is_file():
                fd, temporary = tempfile.mkstemp(prefix=".download-", dir=self.directory)
                try:
                    digest = hashlib.sha256()
                    with (
                        os.fdopen(fd, "wb") as stream,
                        self.request(
                            "?asset_id=" + urllib.parse.quote(identity, safe="")
                        ) as response,
                    ):
                        while data := response.read(65536):
                            if (
                                shutil.disk_usage(self.directory).free
                                < len(data) + 64 * 1024 * 1024
                            ):
                                raise ValueError("Phone storage is nearly full")
                            digest.update(data)
                            stream.write(data)
                    if digest.hexdigest() != checksum:
                        raise ValueError("Gallery image changed during download")
                    os.replace(temporary, path)
                finally:
                    Path(temporary).unlink(missing_ok=True)
            frames.append({"id": identity, "path": path})
        keep = {frame["path"] for frame in frames}
        for path in self.directory.iterdir():
            if path.is_file() and path not in keep:
                path.unlink()
        return frames
