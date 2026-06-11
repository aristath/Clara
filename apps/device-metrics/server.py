#!/usr/bin/env python3
"""Clara device-metrics — host vitals exposer.

Serves GET /metrics → a structured snapshot of the machine Clara runs on:

    {
      "cpu":  {"pct": <busy %>, "temp": <Tctl °C>},
      "ram":  {"pct": <used %>, "temp": <DDR5 °C>},
      "gpu":  {"pct": <busy %>, "temp": <GPU °C>},
      "vram": {"pct": <used %>, "temp": <VRAM °C>}
    }

Sources are sysfs + DRM fdinfo only — no root, no PMU/CAP_PERFMON, no extra
tools. The GPU side targets an Intel Arc (xe driver, e.g. Arc Pro B60): true
engine utilization comes from the per-client `drm-engine-<class>` busy-ns in
/proc/*/fdinfo (Δns / Δwall on the busiest engine), VRAM-used from per-client
`drm-total-vram`, both filtered to the card's PCI device; temps from the `xe`
hwmon. gtidle RC6 residency is only a fallback when no DRM client is visible.
Any missing sensor degrades to null rather than failing.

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


def parse_ns(text):
    """'352138547 ns' → 352138547 (int nanoseconds)."""
    parts = text.split()
    try:
        return int(parts[0]) if parts else 0
    except ValueError:
        return 0


def parse_fdinfo(text):
    info = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, rest = line.split(":", 1)
        info[key.strip()] = rest.strip()
    return info


def aggregate_drm_clients(fdinfo_texts, pdev, anon_seed=0):
    """Per-client VRAM bytes and per-engine busy-ns for DRM clients on `pdev`.

    Returns {client_id: {"vram": bytes, "engines": {class: ns}}}. Each DRM fd
    reports cumulative per-client counters, so we dedupe by drm-client-id (take
    the max) to avoid counting a process once per open fd.
    """
    clients = {}
    anon = anon_seed
    for text in fdinfo_texts:
        info = parse_fdinfo(text)
        if info.get("drm-pdev") != pdev:
            continue
        client = info.get("drm-client-id")
        if client is None:
            client = f"anon-{anon}"
            anon += 1
        vram = sum(
            parse_size_to_bytes(value)
            for key, value in info.items()
            if key.startswith("drm-total-vram")
        )
        engines = {
            key[len("drm-engine-"):]: parse_ns(value)
            for key, value in info.items()
            if key.startswith("drm-engine-") and not key.startswith("drm-engine-capacity-")
        }
        entry = clients.setdefault(client, {"vram": 0, "engines": {}})
        entry["vram"] = max(entry["vram"], vram)
        for cls, ns in engines.items():
            entry["engines"][cls] = max(entry["engines"].get(cls, 0), ns)
    return clients


def drm_vram_used_bytes(clients):
    return sum(c["vram"] for c in clients.values())


def gpu_util_percent(clients0, clients1, elapsed_ns):
    """Busiest-engine utilization % between two per-client fdinfo snapshots.

    Engine busy-ns are cumulative *per client*, so deltas must be taken per
    client (matched by id) and then summed per class — summing across a changing
    client set and diffing the totals spikes whenever a client appears/vanishes
    between reads. Returns None only when no client is present in both snapshots
    (the caller then falls back to RC6 residency); a matched-but-idle client
    correctly yields 0.0.
    """
    if elapsed_ns <= 0:
        return None
    matched = False
    class_delta = {}
    for cid, c1 in clients1.items():
        c0 = clients0.get(cid)
        if c0 is None:
            continue  # new client this window — its cumulative ns isn't a delta
        matched = True
        for cls, ns1 in c1["engines"].items():
            delta = ns1 - c0["engines"].get(cls, 0)
            if delta > 0:
                class_delta[cls] = class_delta.get(cls, 0) + delta
    if not matched:
        return None
    best = max(class_delta.values(), default=0.0)
    return round(min(100.0, max(0.0, 100.0 * best / elapsed_ns)), 1)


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


def read_drm_fdinfos():
    """All readable /proc/*/fdinfo entries that describe a DRM client."""
    texts = []
    for fdinfo in glob.glob("/proc/[0-9]*/fdinfo/*"):
        text = _read(fdinfo)
        if text and "drm-pdev" in text:
            texts.append(text)
    return texts


def collect_metrics():
    device, pdev = xe_card()

    cpu0 = read_cpu_sample()
    clients0 = aggregate_drm_clients(read_drm_fdinfos(), pdev) if pdev else {}
    gpu_idle0 = read_gpu_idle_ms(device)
    started = time.monotonic()
    time.sleep(SAMPLE_MS / 1000)
    elapsed_ns = (time.monotonic() - started) * 1e9
    cpu1 = read_cpu_sample()
    clients1 = aggregate_drm_clients(read_drm_fdinfos(), pdev) if pdev else {}
    gpu_idle1 = read_gpu_idle_ms(device)

    # True engine occupancy from fdinfo busy-ns; fall back to RC6 idle-residency
    # only if no DRM client is visible in both samples.
    gpu_pct = gpu_util_percent(clients0, clients1, elapsed_ns)
    if gpu_pct is None:
        gpu_pct = gpu_busy_percent(gpu_idle0, gpu_idle1, elapsed_ns / 1e6)

    used = drm_vram_used_bytes(clients1) if pdev else None
    vram_pct = round(100 * used / GPU_VRAM_TOTAL_BYTES, 1) if used is not None else None

    return {
        "cpu": {"pct": cpu_percent_from_samples(cpu0, cpu1), "temp": read_cpu_temp()},
        "ram": {"pct": read_mem_percent(), "temp": read_ram_temp()},
        "gpu": {"pct": gpu_pct, "temp": read_xe_hwmon_temp("pkg")},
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
