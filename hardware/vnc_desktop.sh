#!/usr/bin/env bash
set -euo pipefail

display_num="${ASSISTANT_VNC_DISPLAY_NUM:-99}"
geometry="${ASSISTANT_VNC_GEOMETRY:-1280x900}"
depth="${ASSISTANT_VNC_DEPTH:-24}"
vnc_port="${ASSISTANT_VNC_PORT:-$((5900 + display_num))}"
display=":${display_num}"
runtime_dir="${HOME}/.assistant/vnc"

mkdir -p "${runtime_dir}"

server="$(command -v Xtigervnc || true)"
if [[ -z "${server}" ]]; then
	echo "TigerVNC Xtigervnc is required. Install tigervnc-standalone-server." >&2
	exit 1
fi

cleanup() {
	for pid in "${desktop_pids[@]:-}"; do kill "${pid}" 2>/dev/null || true; done
	if [[ -n "${openbox_pid:-}" ]]; then kill "${openbox_pid}" 2>/dev/null || true; fi
	if [[ -n "${vnc_pid:-}" ]]; then kill "${vnc_pid}" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

rm -f "/tmp/.X${display_num}-lock" "/tmp/.X11-unix/X${display_num}"

"${server}" "${display}" \
	-geometry "${geometry}" \
	-depth "${depth}" \
	-rfbport "${vnc_port}" \
	-localhost \
	-SecurityTypes None \
	-AlwaysShared \
	-AcceptKeyEvents \
	-AcceptPointerEvents \
	-noreset \
	> "${runtime_dir}/xvnc.log" 2>&1 &
vnc_pid="$!"

for _ in $(seq 1 80); do
	if ! kill -0 "${vnc_pid}" 2>/dev/null; then
		cat "${runtime_dir}/xvnc.log" >&2 || true
		exit 1
	fi
	if [[ -S "/tmp/.X11-unix/X${display_num}" ]]; then break; fi
	sleep 0.1
done

export DISPLAY="${display}"
openbox > "${runtime_dir}/openbox.log" 2>&1 &
openbox_pid="$!"

desktop_pids=()
if command -v pcmanfm >/dev/null 2>&1; then
	pcmanfm --desktop --profile LXDE-pi > "${runtime_dir}/pcmanfm.log" 2>&1 &
	desktop_pids+=("$!")
fi
if command -v lxpanel-pi >/dev/null 2>&1; then
	lxpanel-pi > "${runtime_dir}/lxpanel.log" 2>&1 &
	desktop_pids+=("$!")
fi
if [[ "${ASSISTANT_TUI_AUTOSTART:-true}" != "false" && -x "${HOME}/.assistant/bin/assistant-tui" && -x "$(command -v lxterminal || true)" ]]; then
	ASSISTANT_BASE_URL="${ASSISTANT_BASE_URL:-http://127.0.0.1:3000}" \
	ASSISTANT_USER="${ASSISTANT_USER:-user-1}" \
	lxterminal \
		--title="Assistant TUI" \
		--geometry="${ASSISTANT_TUI_GEOMETRY:-132x42}" \
		--command="${HOME}/.assistant/bin/assistant-tui" \
		> "${runtime_dir}/assistant-tui-terminal.log" 2>&1 &
	desktop_pids+=("$!")
fi

wait "${vnc_pid}"
