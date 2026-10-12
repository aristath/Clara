#!/usr/bin/env bash
# Install on the host, not inside the toolbox. The deployed collector is root-owned.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run this installer as root on the host." >&2
  exit 1
fi
repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
/usr/bin/python3 -c 'import ctypes; ctypes.CDLL("libze_loader.so.1")'
install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g root -m 0755 "$repo_dir/scripts/clara-intel-metrics.py" /usr/local/libexec/clara-intel-metrics.py
install -o root -g root -m 0644 "$repo_dir/systemd/clara-intel-metrics.service" /etc/systemd/system/clara-intel-metrics.service
systemctl daemon-reload
systemctl enable clara-intel-metrics.service
systemctl restart clara-intel-metrics.service
