#!/usr/bin/env bash
set -euo pipefail

listen_host="${ASSISTANT_BROWSER_NOVNC_HOST:-0.0.0.0}"
listen_port="${ASSISTANT_BROWSER_NOVNC_PORT:-6080}"
display_num="${ASSISTANT_BROWSER_DISPLAY_NUM:-99}"
vnc_port="${ASSISTANT_BROWSER_VNC_PORT:-$((5900 + display_num))}"
web_root="${ASSISTANT_BROWSER_NOVNC_WEB:-/usr/share/novnc}"

if ! command -v websockify >/dev/null 2>&1; then
	echo "websockify is required. Install novnc or websockify." >&2
	exit 1
fi

if [[ ! -d "${web_root}" ]]; then
	echo "noVNC web root not found: ${web_root}" >&2
	exit 1
fi

exec websockify --web "${web_root}" "${listen_host}:${listen_port}" "127.0.0.1:${vnc_port}"
