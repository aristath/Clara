#!/usr/bin/env bash
# Install on the host; only the app user's primary group can reach the control socket.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run this installer as root on the host." >&2
  exit 1
fi
access_user=${1:-${SUDO_USER:-}}
if [ -z "$access_user" ] || ! id "$access_user" >/dev/null 2>&1; then
  echo "Provide the host user running Clara." >&2
  exit 1
fi
repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
access_group=$(id -gn "$access_user")
install -d -o root -g root -m 0755 /usr/local/libexec /etc/systemd/system/clara-gpu-power.service.d
install -o root -g root -m 0755 "$repo_dir/scripts/clara-gpu-power.py" /usr/local/libexec/clara-gpu-power.py
install -o root -g root -m 0644 "$repo_dir/systemd/clara-gpu-power.service" /etc/systemd/system/clara-gpu-power.service
printf '[Service]\nGroup=%s\n' "$access_group" > /etc/systemd/system/clara-gpu-power.service.d/access.conf
chmod 0644 /etc/systemd/system/clara-gpu-power.service.d/access.conf
systemctl daemon-reload
systemctl enable clara-gpu-power.service
systemctl restart clara-gpu-power.service
