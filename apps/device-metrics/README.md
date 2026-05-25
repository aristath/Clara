# Clara Device Metrics

Tiny per-device vitals exposer for the Clara cluster. One instance runs on each
device (the Pi at `clara.example` and the IOTA at `device.example`); the avatar
kiosk server polls each and aggregates the readings into its `/vitals` endpoint.

## Run

```bash
python3 apps/device-metrics/server.py [port]
```

Default port is `9300`. No dependencies beyond the Python standard library.

## HTTP API

```http
GET /metrics
```

```json
{ "cpu": 12.4, "mem": 38.1, "temp": 47.8 }
```

- `cpu`: busy percentage, sampled from two `/proc/stat` reads ~120ms apart.
- `mem`: used percentage from `/proc/meminfo` (`(MemTotal - MemAvailable) / MemTotal`).
- `temp`: hottest `/sys/class/thermal/thermal_zone*/temp` in °C, or `null` if none readable.

Responses send `Access-Control-Allow-Origin: *` so the kiosk can poll directly
if ever needed; normally the kiosk's Node server aggregates them.

## Test

```bash
python3 -m unittest apps.device-metrics.server_test
```
