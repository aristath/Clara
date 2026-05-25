#!/usr/bin/env python3
"""Clara device-metrics — tiny per-device vitals exposer.

Serves GET /metrics → {"cpu", "mem", "temp"} read from /proc and the sysfs
thermal zones. Runs on every device in the cluster (the Pi and the IOTA); the
avatar kiosk server polls each instance and aggregates the readings.

Pure parsing helpers are kept separate from I/O so they can be unit-tested.
"""

import glob
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_PORT = 9300
CPU_SAMPLE_MS = 120


def parse_cpu_times(stat_line):
    """Return (idle, total) jiffies from a /proc/stat 'cpu ...' line."""
    fields = [int(x) for x in stat_line.split()[1:]]
    # user nice system idle iowait irq softirq steal guest guest_nice
    idle = fields[3] + (fields[4] if len(fields) > 4 else 0)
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


def temp_from_zones(readings):
    """Hottest zone in °C from a list of raw millidegree strings."""
    temps = []
    for raw in readings:
        try:
            temps.append(int(str(raw).strip()) / 1000)
        except (TypeError, ValueError):
            continue
    return round(max(temps), 1) if temps else None


def read_cpu_sample():
    with open("/proc/stat", encoding="ascii") as handle:
        return parse_cpu_times(handle.readline())


def sample_cpu_percent(sample_ms=CPU_SAMPLE_MS):
    first = read_cpu_sample()
    time.sleep(sample_ms / 1000)
    return cpu_percent_from_samples(first, read_cpu_sample())


def read_mem_percent():
    with open("/proc/meminfo", encoding="ascii") as handle:
        return mem_percent_from_meminfo(handle.read())


def read_temp_celsius():
    readings = []
    for path in glob.glob("/sys/class/thermal/thermal_zone*/temp"):
        try:
            with open(path, encoding="ascii") as handle:
                readings.append(handle.read())
        except OSError:
            continue
    return temp_from_zones(readings)


def collect_metrics():
    return {
        "cpu": sample_cpu_percent(),
        "mem": read_mem_percent(),
        "temp": read_temp_celsius(),
    }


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
    port = int(argv[1]) if len(argv) > 1 else DEFAULT_PORT
    with ThreadingHTTPServer(("0.0.0.0", port), Handler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main(sys.argv)
