#!/usr/bin/env python3
"""Clara device-metrics — host vitals exposer.

Serves GET /metrics → a structured snapshot of the machine Clara runs on:

    {
      "cpu":  {"pct": <busy %>, "temp": <Tctl °C>},
      "ram":  {"pct": <used %>, "temp": <DDR5 °C>},
      "gpu":  {"pct": <busy %>, "temp": <GPU °C>},
      "vram": {"pct": <used %>, "temp": <VRAM °C>}
    }

CPU/RAM come from sysfs + /proc (no root). The GPU side targets the box's
NVIDIA RTX 3090 (CUDA) via `nvidia-smi --query-gpu`: utilization, memory
used/total, and GPU temperature in a single call. Memory (VRAM) temperature
is not exposed by consumer GeForce cards, so it reports as null. Any missing
sensor degrades to null rather than failing.

Pure parsing helpers are kept separate from I/O so they can be unit-tested.
"""

import glob
import json
import os
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_PORT = 9300
SAMPLE_MS = 200  # window for CPU busy sampling

# Fields requested from nvidia-smi, in order; parse_nvidia_smi() depends on this.
NVIDIA_QUERY = "utilization.gpu,memory.used,memory.total,temperature.gpu,temperature.memory"

# ── Pure helpers (unit-tested) ───────────────────────────────────────────────


def parse_cpu_times(stat_line):
    """Return (idle, total) jiffies from a /proc/stat 'cpu ...' line."""
    fields = [int(x) for x in stat_line.split()[1:]]
    idle = fields[3] + (fields[4] if len(fields) > 4 else 0)  # idle + iowait
    return idle, sum(fields)


def cpu_percent_from_samples(first, second):
    """Busy percentage between two (idle, total) samples."""
    idle_delta = second[0] - first[0]
    total_delta = second[1] - first[1]
    if total_delta <= 0:
        return 0.0
    return round(100 * (1 - idle_delta / total_delta), 1)


def mem_percent_from_meminfo(text):
    """Used-memory percentage from /proc/meminfo contents."""
    info = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, rest = line.split(":", 1)
        info[key.strip()] = int(rest.split()[0])  # kB
    total = info.get("MemTotal", 0)
    available = info.get("MemAvailable", 0)
    if total <= 0:
        return 0.0
    return round(100 * (total - available) / total, 1)


def max_temp_celsius(millidegree_values):
    """Hottest reading in °C from raw millidegree strings/ints, or None."""
    temps = []
    for raw in millidegree_values:
        try:
            temps.append(int(str(raw).strip()) / 1000)
        except (TypeError, ValueError):
            continue
    return round(max(temps), 1) if temps else None


def temp_by_label(label_temps, label):
    """°C for the first (label, millidegree) pair whose label matches, or None."""
    for lbl, milli in label_temps:
        if lbl and lbl.lower() == label.lower():
            try:
                return round(int(milli) / 1000, 1)
            except (TypeError, ValueError):
                return None
    return None


def parse_nvidia_smi(text):
    """GPU stats from one nvidia-smi CSV line (noheader,nounits).

    Expects the NVIDIA_QUERY field order: utilization.gpu (%), memory.used
    (MiB), memory.total (MiB), temperature.gpu (°C), temperature.memory (°C).
    Returns {"gpu_pct", "vram_pct", "gpu_temp", "vram_temp"}. 'N/A', missing,
    or unparseable fields degrade to None (e.g. VRAM temp on GeForce cards).
    """
    fields = [f.strip() for f in text.split(",")] if text else []

    def num(index):
        if index >= len(fields):
            return None
        try:
            return float(fields[index])
        except ValueError:
            return None

    gpu_pct, used, total, gpu_temp, vram_temp = (num(i) for i in range(5))
    vram_pct = round(100 * used / total, 1) if used is not None and total else None
    return {
        "gpu_pct": round(gpu_pct, 1) if gpu_pct is not None else None,
        "vram_pct": vram_pct,
        "gpu_temp": round(gpu_temp, 1) if gpu_temp is not None else None,
        "vram_temp": round(vram_temp, 1) if vram_temp is not None else None,
    }


# ── I/O readers ──────────────────────────────────────────────────────────────


def read_cpu_sample():
    with open("/proc/stat", encoding="ascii") as handle:
        return parse_cpu_times(handle.readline())


def read_mem_percent():
    try:
        with open("/proc/meminfo", encoding="ascii") as handle:
            return mem_percent_from_meminfo(handle.read())
    except OSError:
        return None


def _read(path):
    try:
        with open(path, encoding="ascii") as handle:
            return handle.read().strip()
    except OSError:
        return None


def hwmon_dirs_by_name(name):
    dirs = []
    for path in glob.glob("/sys/class/hwmon/hwmon*"):
        if _read(os.path.join(path, "name")) == name:
            dirs.append(path)
    return dirs


def label_temps(hwmon_dir):
    """List of (label, millidegree-int) for every temp*_input in a hwmon dir."""
    out = []
    for inp in sorted(glob.glob(os.path.join(hwmon_dir, "temp*_input"))):
        raw = _read(inp)
        if raw is None:
            continue
        try:
            milli = int(raw)
        except ValueError:
            continue
        label = _read(inp[: -len("_input")] + "_label") or ""
        out.append((label, milli))
    return out


def read_cpu_temp():
    for hwmon in hwmon_dirs_by_name("k10temp"):  # AMD Ryzen
        temps = label_temps(hwmon)
        return temp_by_label(temps, "Tctl") or max_temp_celsius(m for _, m in temps)
    return None


def read_ram_temp():
    values = []
    for hwmon in hwmon_dirs_by_name("spd5118"):  # DDR5 SPD hub sensors
        values.extend(m for _, m in label_temps(hwmon))
    return max_temp_celsius(values)


def read_nvidia_smi():
    """First GPU's CSV stats line from nvidia-smi, or None if unavailable."""
    try:
        result = subprocess.run(
            [
                "nvidia-smi",
                f"--query-gpu={NVIDIA_QUERY}",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    lines = result.stdout.strip().splitlines()
    return lines[0] if lines else None


def collect_metrics():
    cpu0 = read_cpu_sample()
    time.sleep(SAMPLE_MS / 1000)
    cpu1 = read_cpu_sample()

    gpu = parse_nvidia_smi(read_nvidia_smi())

    return {
        "cpu": {"pct": cpu_percent_from_samples(cpu0, cpu1), "temp": read_cpu_temp()},
        "ram": {"pct": read_mem_percent(), "temp": read_ram_temp()},
        "gpu": {"pct": gpu["gpu_pct"], "temp": gpu["gpu_temp"]},
        "vram": {"pct": gpu["vram_pct"], "temp": gpu["vram_temp"]},
    }


# ── HTTP ─────────────────────────────────────────────────────────────────────


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?", 1)[0] != "/metrics":
            self.send_response(404)
            self.end_headers()
            return
        payload = json.dumps(collect_metrics()).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_args):  # silence per-request logging
        pass


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("-")]
    if "--once" in argv:  # print one reading and exit (for testing on the host)
        print(json.dumps(collect_metrics(), indent=2))
        return
    port = int(args[0]) if args else DEFAULT_PORT
    with ThreadingHTTPServer(("0.0.0.0", port), Handler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main(sys.argv)
