#!/usr/bin/env bash
set -euo pipefail

VENDOR_DIR="/home/aristath/.assistant/vendor/rpi_ws281x"
DRIVER_DIR="$VENDOR_DIR/rp1_ws281x_pwm"

if [[ ! -d "$VENDOR_DIR/.git" ]]; then
  mkdir -p "$(dirname "$VENDOR_DIR")"
  git clone --depth 1 --branch pi5 https://github.com/jgarff/rpi_ws281x.git "$VENDOR_DIR"
fi

make -C "$DRIVER_DIR"
(cd "$DRIVER_DIR" && ./dts.sh)

if ! lsmod | grep -q '^rp1_ws281x_pwm'; then
  insmod "$DRIVER_DIR/rp1_ws281x_pwm.ko" pwm_channel=2 || true
fi

dtoverlay -d "$DRIVER_DIR" rp1_ws281x_pwm || true
pinctrl set 18 a3 pn || true

if [[ -e /dev/ws281x_pwm ]]; then
  chgrp gpio /dev/ws281x_pwm || true
  chmod 660 /dev/ws281x_pwm || true
fi
