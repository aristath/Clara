#!/usr/bin/env bash
# One-time migration cleanup. Run inside the Clara toolbox as the app owner.
set -euo pipefail

pattern='(^|/)node ([^ ]*/)?build/tui[.]js$'

signal_legacy() {
	local status=0
	pkill "-$1" -f "$pattern" || status=$?
	# No matching process is already the desired state. Other errors are fatal.
	if ((status > 1)); then
		echo "Cannot signal the legacy Clara process (exit $status)." >&2
		return "$status"
	fi
}

wait_for_exit() {
	timeout "$1" bash -c '
		while true; do
			status=0
			pgrep -f "$1" >/dev/null || status=$?
			case "$status" in
				0) sleep 0.1 ;;
				1) exit 0 ;;
				*) exit "$status" ;;
			esac
		done
	' _ "$pattern"
}

signal_legacy TERM
status=0
wait_for_exit 25s || status=$?
case "$status" in
	0) exit 0 ;;
	124) echo "Legacy Clara did not stop within 25 seconds; sending SIGKILL." >&2 ;;
	*) echo "Cannot verify legacy Clara shutdown (exit $status)." >&2; exit "$status" ;;
esac

signal_legacy KILL
status=0
wait_for_exit 5s || status=$?
if ((status != 0)); then
	echo "Legacy Clara shutdown could not be confirmed; do not start Core." >&2
	exit "$status"
fi
