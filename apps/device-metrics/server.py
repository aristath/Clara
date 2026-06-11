#!/usr/bin/env python3
"""Clara device-metrics — host vitals exposer.

Serves GET /metrics → a structured snapshot of the machine Clara runs on:

    {
      "cpu":  {"pct": <busy %>, "temp": <Tctl °C>},
      "ram":  {"pct": <used %>, "temp": <DDR5 °C>},
      "gpu":  {"pct": <busy %>, "temp": <GPU °C>},
      "vram": {"pct": <used %>, "temp": <VRAM °C>}
    }

Sources are sysfs + DRM fdinfo only — no root, no extra tools. The GPU side
targets an Intel Arc (xe driver, e.g. Arc Pro B60): util comes from gtidle RC6
residency (the xe driver exposes no busy% in fdinfo), VRAM-used from summing
per-client `drm-total-vram` in /proc/*/fdinfo filtered to the card's PCI device
(the method nvtop uses), and temps from the `xe` hwmon. Any missing sensor
degrades to null rather than failing.

Pure parsing helpers are kept separate from I/O so they can be unit-tested.
"""

import glob
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_PORT = 9300
SAMPLE_MS = 200  # window for CPU + GPU busy sampling

# Intel Arc Pro B60 = 24 GiB GDDR6 (the PCI BAR rounds up to 32 GiB, so it can't
# be auto-detected accurately; the physical size is fixed by the SKU).
GPU_VRAM_TOTAL_BYTES = 24 * 1024**3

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


def gpu_busy_percent(idle0_ms, idle1_ms, elapsed_ms):
    """GPU busy% from two RC6 idle-residency samples over elapsed_ms."""
    if idle0_ms is None or idle1_ms is None or elapsed_ms <= 0:
        return None
    busy = 100.0 * (1 - (idle1_ms - idle0_ms) / elapsed_ms)
    return round(min(100.0, max(0.0, busy)), 1)


def parse_size_to_bytes(text):
    """'195040 KiB' → bytes. Bare numbers are treated as bytes."""
    parts = text.split()
    if not parts:
        return 0
    try:
        num = float(parts[0])
    except ValueError:
        return 0
    unit = parts[1].lower() if len(parts) > 1 else "b"
    mult = {
        "b": 1, "kib": 1024, "mib": 1024**2, "gib": 1024**3,
        "kb": 1000, "mb": 1000**2, "gb": 1000**3,
    }.get(unit, 1)
    return int(num * mult)


def vram_used_bytes_from_fdinfos(fdinfo_texts, pdev):
    """Sum drm-total-vram across unique clients on `pdev` (e.g. '0000:03:00.0').

    Each DRM fd reports its client's totals, so we dedupe by drm-client-id to
    avoid counting a process once per open fd.
    """
    by_client = {}
    anon = 0
    for text in fdinfo_texts:
        info = {}
        for line in text.splitlines():
            if ":" not in line:
                continue
            key, rest = line.split(":", 1)
            info[key.strip()] = rest.strip()
        if info.get("drm-pdev") != pdev:
            continue
        vram = sum(
            parse_size_to_bytes(value)
            for key, value in info.items()
            if key.startswith("drm-total-vram")
        )
        client = info.get("drm-client-id")
        if client is None:
            anon += vram
        else:
            by_client[client] = max(by_client.get(client, 0), vram)
    return sum(by_client.values()) + anon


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


def xe_card():
    """(drm device path, PCI pdev) for the first xe-driver GPU, or (None, None)."""
    for device in glob.glob("/sys/class/drm/card*/device"):
        driver = os.path.realpath(os.path.join(device, "driver"))
        if os.path.basename(driver) == "xe":
            return device, os.path.basename(os.path.realpath(device))
    return None, None


def read_gpu_idle_ms(device):
    if not device:
        return None
    raw = _read(os.path.join(device, "tile0", "gt0", "gtidle", "idle_residency_ms"))
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def read_xe_hwmon_temp(label):
    for hwmon in hwmon_dirs_by_name("xe"):
        return temp_by_label(label_temps(hwmon), label)
    return None


def read_vram_used_bytes(pdev):
    if not pdev:
        return None
    texts = []
    for fdinfo in glob.glob("/proc/[0-9]*/fdinfo/*"):
        text = _read(fdinfo)
        if text and "drm-pdev" in text:
            texts.append(text)
    return vram_used_bytes_from_fdinfos(texts, pdev)


def collect_metrics():
    device, pdev = xe_card()

    cpu0 = read_cpu_sample()
    gpu_idle0 = read_gpu_idle_ms(device)
    started = time.monotonic()
    time.sleep(SAMPLE_MS / 1000)
    cpu1 = read_cpu_sample()
    gpu_idle1 = read_gpu_idle_ms(device)
    elapsed_ms = (time.monotonic() - started) * 1000

    used = read_vram_used_bytes(pdev)
    vram_pct = round(100 * used / GPU_VRAM_TOTAL_BYTES, 1) if used is not None else None

    return {
        "cpu": {"pct": cpu_percent_from_samples(cpu0, cpu1), "temp": read_cpu_temp()},
        "ram": {"pct": read_mem_percent(), "temp": read_ram_temp()},
        "gpu": {"pct": gpu_busy_percent(gpu_idle0, gpu_idle1, elapsed_ms), "temp": read_xe_hwmon_temp("pkg")},
        "vram": {"pct": vram_pct, "temp": read_xe_hwmon_temp("vram")},
    }


# ── HTTP ─────────────────────────────────────────────────────────────────────


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802 (http.server API)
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
