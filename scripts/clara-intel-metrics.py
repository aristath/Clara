"""Read Intel VRAM and device activity via Level Zero Sysman, without Python packages.

ABI definitions: https://github.com/oneapi-src/level-zero/blob/master/include/zes_api.h
Unsupported counters are omitted rather than reported as zero.
"""

import argparse
import ctypes as c
import json
import os
import sys
import tempfile
import time
from pathlib import Path


class PciAddress(c.Structure):
    _fields_ = [(key, c.c_uint32) for key in ("domain", "bus", "device", "function")]


class PciSpeed(c.Structure):
    _fields_ = [("gen", c.c_int32), ("width", c.c_int32), ("bandwidth", c.c_int64)]


class PciProperties(c.Structure):
    _fields_ = [
        ("stype", c.c_uint32),
        ("next", c.c_void_p),
        ("address", PciAddress),
        ("speed", PciSpeed),
        ("bandwidth", c.c_uint32),
        ("packets", c.c_uint32),
        ("replay", c.c_uint32),
    ]


class MemoryProperties(c.Structure):
    _fields_ = [
        ("stype", c.c_uint32),
        ("next", c.c_void_p),
        ("type", c.c_uint32),
        ("subdevice", c.c_uint32),
        ("subdevice_id", c.c_uint32),
        ("location", c.c_uint32),
        ("physical_size", c.c_uint64),
        ("bus_width", c.c_int32),
        ("channels", c.c_int32),
    ]


class MemoryState(c.Structure):
    _fields_ = [
        ("stype", c.c_uint32),
        ("next", c.c_void_p),
        ("health", c.c_uint32),
        ("free", c.c_uint64),
        ("size", c.c_uint64),
    ]


class EngineProperties(c.Structure):
    _fields_ = [
        ("stype", c.c_uint32),
        ("next", c.c_void_p),
        ("type", c.c_uint32),
        ("subdevice", c.c_uint32),
        ("subdevice_id", c.c_uint32),
    ]


class EngineStats(c.Structure):
    _fields_ = [("active", c.c_uint64), ("timestamp", c.c_uint64)]


def handles(api, name, parent=None):
    fn = getattr(api, name)
    prefix = [] if parent is None else [parent]
    fn.argtypes = ([] if parent is None else [c.c_void_p]) + [
        c.POINTER(c.c_uint32),
        c.POINTER(c.c_void_p),
    ]
    count = c.c_uint32()
    if fn(*prefix, c.byref(count), None) != 0 or not count.value:
        return []
    result = (c.c_void_p * count.value)()
    if fn(*prefix, c.byref(count), result) != 0:
        return []
    return [c.c_void_p(value) for value in result[: count.value]]


def client_counters():
    """Deduplicate DRM clients as specified by docs.kernel.org/gpu/drm-usage-stats.html."""
    clients = {}
    for process in Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            files = list((process / "fdinfo").iterdir())
        except OSError:
            continue
        for file in files:
            try:
                fields = dict(
                    line.split(":", 1) for line in file.read_text().splitlines() if ":" in line
                )
            except OSError:
                continue
            fields = {key: value.strip() for key, value in fields.items()}
            if fields.get("drm-driver") not in ("xe", "i915"):
                continue
            identity = (fields.get("drm-pdev"), fields.get("drm-client-id"))
            if not all(identity) or identity in clients:
                continue
            clients[identity] = fields
    return clients


def client_loads(before, after, elapsed_ns):
    loads = {}
    for identity, current in after.items():
        previous = before.get(identity)
        if previous is None:
            continue
        device, _ = identity
        for key, value in current.items():
            if key.startswith("drm-cycles-"):
                engine = key.removeprefix("drm-cycles-")
                total_key = f"drm-total-cycles-{engine}"
                if total_key not in current or total_key not in previous:
                    continue
                elapsed = int(current[total_key]) - int(previous[total_key])
            elif key.startswith("drm-engine-") and not key.startswith("drm-engine-capacity-"):
                engine = key.removeprefix("drm-engine-")
                if f"drm-cycles-{engine}" in current:
                    continue
                elapsed = elapsed_ns
            else:
                continue
            if key not in previous or elapsed <= 0:
                continue
            active = int(value.split()[0]) - int(previous[key].split()[0])
            if active < 0:
                continue
            capacity = max(1, int(current.get(f"drm-engine-capacity-{engine}", "1")))
            per_engine = loads.setdefault(device, {})
            per_engine[engine] = per_engine.get(engine, 0) + 100 * active / elapsed / capacity
    return {device: min(100, max(engines.values())) for device, engines in loads.items() if engines}


def read_metrics():
    api = c.CDLL("libze_loader.so.1")
    api.zesInit.argtypes = [c.c_uint32]
    if api.zesInit(0) != 0:
        return []
    for name, struct in (
        ("zesDevicePciGetProperties", PciProperties),
        ("zesMemoryGetProperties", MemoryProperties),
        ("zesMemoryGetState", MemoryState),
        ("zesEngineGetProperties", EngineProperties),
        ("zesEngineGetActivity", EngineStats),
    ):
        getattr(api, name).argtypes = [c.c_void_p, c.POINTER(struct)]
    result = []
    for driver in handles(api, "zesDriverGet"):
        for device in handles(api, "zesDeviceGet", driver):
            pci = PciProperties(stype=2)
            if api.zesDevicePciGetProperties(device, c.byref(pci)) != 0:
                continue
            total, used = 0, 0
            for memory in handles(api, "zesDeviceEnumMemoryModules", device):
                props = MemoryProperties(stype=11)
                state = MemoryState(stype=30)
                if api.zesMemoryGetProperties(memory, c.byref(props)) != 0 or props.location != 1:
                    continue
                if api.zesMemoryGetState(memory, c.byref(state)) != 0:
                    continue
                capacity = props.physical_size or state.size
                if capacity > 0 and state.free <= capacity:
                    total += capacity
                    used += capacity - state.free
            address = pci.address
            engines = []
            for engine in handles(api, "zesDeviceEnumEngineGroups", device):
                props = EngineProperties(stype=5)
                stats = EngineStats()
                # ALL is aggregate device activity, avoiding double counting engines.
                if (
                    api.zesEngineGetProperties(engine, c.byref(props)) == 0
                    and props.type == 0
                    and api.zesEngineGetActivity(engine, c.byref(stats)) == 0
                ):
                    engines.append((engine, stats))
            load = None
            if engines:
                time.sleep(0.15)
                loads = []
                for engine, previous in engines:
                    current = EngineStats()
                    if api.zesEngineGetActivity(engine, c.byref(current)) == 0:
                        elapsed = current.timestamp - previous.timestamp
                        active = current.active - previous.active
                        if elapsed > 0 and active >= 0:
                            loads.append(min(100, 100 * active / elapsed))
                if loads:
                    load = max(loads)
            result.append(
                {
                    "id": (
                        f"{address.domain:04x}:{address.bus:02x}:"
                        f"{address.device:02x}.{address.function}"
                    ),
                    "totalBytes": total or None,
                    "usedBytes": used if total else None,
                    "loadPercent": load,
                    "loadSource": "device" if load is not None else None,
                    "loadError": (
                        None if load is not None else "Intel engine activity counters unavailable"
                    ),
                }
            )
    return result


def snapshot():
    """The host service publishes device counters only, never partial client activity."""
    try:
        devices = read_metrics()
        error = None if devices else "No Intel device telemetry available"
    except Exception as exc:
        devices = []
        error = f"Intel telemetry failed: {exc}"
    return {"sampledAt": int(time.time() * 1000), "devices": devices, "error": error}


def publish(path, value):
    """Readers see either the complete previous sample or the complete new one."""
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as file:
            temporary = Path(file.name)
            json.dump(value, file)
            file.write("\n")
            file.flush()
            os.fchmod(file.fileno(), 0o644)
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def watch(path):
    previous_error = None
    while True:
        started = time.monotonic()
        value = snapshot()
        publish(path, value)
        error = value["error"] or next(
            (device.get("loadError") for device in value["devices"] if device.get("loadError")),
            None,
        )
        if error != previous_error:
            print(error or "Intel device telemetry recovered", file=sys.stderr, flush=True)
            previous_error = error
        time.sleep(max(0, 2 - (time.monotonic() - started)))


def published_metrics():
    """Older running Core builds invoke this helper; consume the same host sample."""
    for path in (
        Path("/run/host/run/clara/gpu-metrics.json"),
        Path("/run/clara/gpu-metrics.json"),
    ):
        try:
            value = json.loads(path.read_text())
        except FileNotFoundError:
            continue
        if not isinstance(value, dict) or not isinstance(value.get("devices"), list):
            raise ValueError("Invalid Intel telemetry file")
        if value.get("error"):
            raise ValueError(value["error"])
        age = int(time.time() * 1000) - value["sampledAt"]
        if age > 6000 or age < -2000:
            raise ValueError("Intel telemetry sample is stale")
        if not value.get("devices"):
            raise ValueError("No Intel device telemetry available")
        return value["devices"]
    raise FileNotFoundError("Intel host telemetry service is unavailable")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--watch", action="store_true")
    parser.add_argument("--output", type=Path, default=Path("/run/clara/gpu-metrics.json"))
    args = parser.parse_args()
    if args.watch:
        watch(args.output)
        sys.exit(0)
    try:
        metrics = published_metrics()
    except (OSError, ValueError, KeyError, TypeError) as exc:
        try:
            metrics = read_metrics()
        except (OSError, AttributeError):
            metrics = []
        for metric in metrics:
            metric.update(loadPercent=None, loadSource=None, loadError=str(exc))
    print(json.dumps(metrics))
