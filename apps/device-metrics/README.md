# Clara Device Metrics

Tiny per-device vitals exposer for the Clara box. Runs on the host (where it can
read `/proc`, `/sys` hwmon, and `nvidia-smi`); Clara surfaces can poll it for
terminal or web runtime metrics.

## Run

```bash
python3 apps/device-metrics/server.py [port]
```

Default port is `9300`. No dependencies beyond the Python standard library
(plus `nvidia-smi` on the host for the GPU side).

## HTTP API

```http
GET /metrics
```

```json
{
  "cpu": { "pct": 12.4, "temp": 47.8 },
  "ram": { "pct": 38.1, "temp": 45.0 },
  "gpu": { "pct": 3.0, "temp": 46.0 },
  "vram": { "pct": 64.2, "temp": null }
}
```

- `cpu.pct`: busy %, sampled from two `/proc/stat` reads ~200ms apart; `cpu.temp`: `k10temp` Tctl (AMD Ryzen).
- `ram.pct`: used % from `/proc/meminfo`; `ram.temp`: hottest `spd5118` DDR5 SPD sensor.
- `gpu` / `vram`: from `nvidia-smi --query-gpu` on the host's NVIDIA RTX 3090 —
  utilization %, memory used/total %, and GPU temperature. VRAM temperature is
  not exposed by consumer GeForce cards, so `vram.temp` is `null`.
- Any unreadable sensor degrades to `null` rather than failing the response.

Responses send `Access-Control-Allow-Origin: *` so Clara surfaces can poll
directly if ever needed.

## Test

```bash
python3 -m unittest apps.device-metrics.server_test
```
