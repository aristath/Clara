# Unicorn HAT Activity Display

`hardware/unicorn_status_daemon.py` is a local hardware microservice for the
Pimoroni Unicorn HAT or Unicorn HAT HD. It subscribes to the assistant activity
stream at `/api/activity/stream` and renders events without adding any hardware
logic to the assistant core.

Brightness is forced in code to the lowest non-zero global value:

```text
1 / 255 = 0.0039215686
```

`0` is used only when clearing or shutting the display off. There is no
environment variable to raise brightness.

## Token Pixels

Each token event reserves one currently-unlit pixel for two seconds.

```text
t=0s  3 token events  -> 3 pixels light, released at t=2s
t=1s  7 token events  -> 7 other pixels light, released at t=3s
t=2s  first 3 pixels released
t=3s  next 7 pixels released
```

If the matrix is full, new token pixels are dropped. Existing token pixels are
not stolen before their two-second lease expires.

## Drivers

The daemon auto-detects drivers in this order:

1. `unicornhathd` for Unicorn HAT HD, 16x16
2. `unicornhat` for classic Unicorn HAT, 8x8
3. simulator fallback

Override detection with:

```sh
UNICORN_DRIVER=auto|hd|classic|sim
```

## User Service

Install the user service on the Pi:

```sh
mkdir -p ~/.config/systemd/user
cp ~/assistant/systemd/unicorn-status.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now unicorn-status.service
```

The service is safe to run before the Pimoroni Python package is installed; it
will use the simulator fallback and switch to the hardware driver after the
matching package is installed and the service is restarted.
