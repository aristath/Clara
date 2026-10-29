#!/usr/bin/env python3
"""Host-only RTX 3090 power control. The socket accepts status/normal/turbo only."""

import json
import math
import os
import signal
import socketserver
import subprocess
from pathlib import Path

SOCKET = Path("/run/clara-gpu-power/control.sock")
LIMITS = {"normal": 275, "turbo": 350}


class GpuPower:
    def __init__(self, run=subprocess.run):
        self.run = run
        devices = self.command("--query-gpu=uuid,pci.bus_id,name", "--format=csv,noheader,nounits")
        matches = []
        for line in devices.splitlines():
            fields = [value.strip() for value in line.split(",")]
            if len(fields) == 3 and fields[2].endswith("RTX 3090"):
                matches.append(fields)
        if len(matches) != 1:
            raise RuntimeError("Expected exactly one RTX 3090")
        self.uuid, bus, _ = matches[0]
        self.gpu_id = bus.lower().replace("00000000:", "0000:", 1)

    def command(self, *args):
        result = self.run(
            ["/usr/bin/nvidia-smi", *args],
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        )
        return result.stdout.strip()

    def apply(self, action):
        if action not in {"status", *LIMITS}:
            raise ValueError("Expected status, normal or turbo")
        if action in LIMITS:
            self.command("--id", self.uuid, "--power-limit", str(LIMITS[action]))
        watts = float(
            self.command(
                "--id", self.uuid, "--query-gpu=power.limit", "--format=csv,noheader,nounits"
            )
        )
        if not math.isfinite(watts) or watts <= 0:
            raise RuntimeError("Invalid GPU power reading")
        if action in LIMITS and abs(watts - LIMITS[action]) > 0.5:
            raise RuntimeError("GPU did not apply the requested power limit")
        return {
            "gpuId": self.gpu_id,
            "powerLimitWatts": watts,
            "normalPowerLimitWatts": LIMITS["normal"],
            "turboPowerLimitWatts": LIMITS["turbo"],
        }


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(3)
        try:
            raw = self.rfile.readline(257)
            if len(raw) > 256 or not raw.endswith(b"\n"):
                raise ValueError("Invalid request")
            request = json.loads(raw)
            if not isinstance(request, dict) or set(request) != {"action"}:
                raise ValueError("Invalid request")
            result = self.server.gpu.apply(request["action"])
        except (ValueError, TypeError, OSError, RuntimeError, subprocess.SubprocessError) as error:
            result = {"error": str(error)}
        self.wfile.write(json.dumps(result, allow_nan=False).encode() + b"\n")


def main():
    if os.geteuid() != 0:
        raise SystemExit("Run the host service as root")
    gpu = GpuPower()
    # Keep the selected limit when the last model releases its CUDA context.
    gpu.command("--id", gpu.uuid, "--persistence-mode", "1")
    gpu.apply("normal")
    SOCKET.parent.mkdir(mode=0o750, parents=True, exist_ok=True)
    SOCKET.unlink(missing_ok=True)
    signal.signal(signal.SIGTERM, lambda *_: exit(0))
    try:
        with socketserver.UnixStreamServer(str(SOCKET), Handler) as server:
            server.gpu = gpu
            os.chmod(SOCKET, 0o660)
            server.serve_forever()
    finally:
        SOCKET.unlink(missing_ok=True)
        gpu.apply("normal")


if __name__ == "__main__":
    main()
