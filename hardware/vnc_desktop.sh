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

wait_for_backend() {
	if ! command -v curl >/dev/null 2>&1; then
		return
	fi
	if [[ "${ASSISTANT_TUI_WAIT_FOR_APP:-true}" == "false" ]]; then
		return
	fi
	for _ in $(seq 1 "${ASSISTANT_TUI_WAIT_SECONDS:-20}"); do
		if curl -fsS "${ASSISTANT_BASE_URL:-http://127.0.0.1:3000}/api/vnc" >/dev/null 2>&1; then
			return
		fi
		sleep 1
	done
}

fullscreen_tui_window() {
	if ! command -v wmctrl >/dev/null 2>&1; then
		return
	fi
	for _ in $(seq 1 40); do
		if wmctrl -r "Assistant TUI" -b add,fullscreen >/dev/null 2>&1; then
			return
		fi
		sleep 0.25
	done
}

if [[ "${ASSISTANT_TUI_AUTOSTART:-true}" != "false" && -x "${HOME}/.assistant/bin/assistant-tui" ]]; then
	wait_for_backend &
	wait_pid="$!"
	wait "${wait_pid}" || true

	if command -v xterm >/dev/null 2>&1; then
		ASSISTANT_BASE_URL="${ASSISTANT_BASE_URL:-http://127.0.0.1:3000}" \
		ASSISTANT_USER="${ASSISTANT_USER:-user-1}" \
		xterm \
			-title "Assistant TUI" \
			-name "assistant-tui" \
			-geometry "${ASSISTANT_TUI_GEOMETRY:-160x52}+0+0" \
			-bg black \
			-fg "#dff6df" \
			-fa Monospace \
			-fs "${ASSISTANT_TUI_FONT_SIZE:-11}" \
			-e "${HOME}/.assistant/bin/assistant-tui" \
			> "${runtime_dir}/assistant-tui-terminal.log" 2>&1 &
		desktop_pids+=("$!")
		fullscreen_tui_window &
	elif command -v lxterminal >/dev/null 2>&1; then
		ASSISTANT_BASE_URL="${ASSISTANT_BASE_URL:-http://127.0.0.1:3000}" \
		ASSISTANT_USER="${ASSISTANT_USER:-user-1}" \
		lxterminal \
			--title="Assistant TUI" \
			--geometry="${ASSISTANT_TUI_GEOMETRY:-132x42}" \
			--command="${HOME}/.assistant/bin/assistant-tui" \
			> "${runtime_dir}/assistant-tui-terminal.log" 2>&1 &
		desktop_pids+=("$!")
		fullscreen_tui_window &
	fi
fi

wait "${vnc_pid}"
