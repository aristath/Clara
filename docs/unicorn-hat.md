# Unicorn HAT Activity Display

`hardware/unicorn_status_daemon.py` is a local hardware microservice for the
Pimoroni Unicorn HAT or Unicorn HAT HD. It subscribes to the assistant activity
stream at `/api/activity/stream` and renders events without adding any hardware
logic to the assistant core.

Brightness is forced in code to the lowest non-zero global value:

```text
1 / 255 = 0.0039215686
```

`0` is used only when clearing or shutting the display off. During hardware
debugging, `UNICORN_DEBUG_BRIGHTNESS` may temporarily raise brightness up to
`0.2`; remove it once visibility is confirmed.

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

## Heartbeat

The assistant emits a structured `system.heartbeat` activity event every five
seconds while the app process is alive. The event includes app health metadata
such as status, pid, uptime, and memory usage. The Unicorn daemon maps each
heartbeat to a tiny center dot on the classic 8x8 HAT with the same two-second
lease model. It breathes smoothly from off to visible and back to off during
that two-second lease. On larger HAT HD displays it uses a single center pixel.

At the forced brightness of `1/255`, Unicorn HAT HD truncates
`channel * brightness` to an integer. For a pixel to be visible at the minimum
hardware step, any lit colour channel must therefore be `255`.

## Drivers

The daemon auto-detects drivers from the HAT EEPROM when available. A classic
`Unicorn HAT` product is driven through the classic `unicornhat`/WS281x path;
otherwise it tries drivers in this order:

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
# Unicorn HAT HD needs the normal SPI0 device at /dev/spidev0.0.
# Enable SPI through raspi-config or by setting dtparam=spi=on in
# /boot/firmware/config.txt, then reboot if /dev/spidev0.0 is absent.
python3 -m venv ~/.assistant/venvs/unicorn
~/.assistant/venvs/unicorn/bin/python -m pip install --upgrade pip setuptools wheel
~/.assistant/venvs/unicorn/bin/python -m pip install unicornhathd unicornhat numpy
mkdir -p ~/.config/systemd/user
cp ~/assistant/systemd/unicorn-status.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now unicorn-status.service
```

On Raspberry Pi 5, the classic Unicorn HAT also needs the experimental
`rpi_ws281x` Pi 5 kernel module. Install the root setup service:

```sh
sudo cp ~/assistant/systemd/unicorn-classic-setup.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now unicorn-classic-setup.service
```

The service is safe to run before the Pimoroni Python package is installed; it
will use the simulator fallback and switch to the hardware driver after the
matching package is installed and the service is restarted.
