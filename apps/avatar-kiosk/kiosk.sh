#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${AVATAR_APP_DIR:-/home/aristath/clara/apps/avatar-kiosk}"
PORT="${AVATAR_PORT:-2747}"
HOST="${AVATAR_HOST:-127.0.0.1}"
URL="${AVATAR_URL:-http://${HOST}:${PORT}}"
AVATAR_X="${AVATAR_X:-0}"
AVATAR_Y="${AVATAR_Y:-0}"
AVATAR_W="${AVATAR_W:-1024}"
AVATAR_H="${AVATAR_H:-600}"
AVATAR_OUTPUT="${AVATAR_OUTPUT:-HDMI-A-2}"
AVATAR_MODE="${AVATAR_MODE:-1024x600@43.066002Hz}"
BROWSER="${AVATAR_BROWSER:-chromium}"

export DISPLAY="${DISPLAY:-:0}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

cleanup() {
  if [ -n "${CHROMIUM_PID:-}" ]; then
    kill "$CHROMIUM_PID" 2>/dev/null || true
  fi
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

display_number="${DISPLAY#:}"
display_number="${display_number%%.*}"
for _ in $(seq 1 300); do
  if [ -S "/tmp/.X11-unix/X${display_number}" ]; then
    break
  fi
  sleep 1
done

if command -v wlr-randr >/dev/null 2>&1; then
  wlr-randr --output "$AVATAR_OUTPUT" --mode "$AVATAR_MODE" --pos "${AVATAR_X},${AVATAR_Y}" || true
fi

cd "$APP_DIR"
node server.mjs &
SERVER_PID=$!

for _ in $(seq 1 100); do
  if curl -fsS "http://${HOST}:${PORT}/health" >/dev/null; then
    break
  fi
  sleep 0.1
done

if ! curl -fsS "http://${HOST}:${PORT}/health" >/dev/null; then
  echo "clara-avatar did not become ready at http://${HOST}:${PORT}/health" >&2
  exit 1
fi

"$BROWSER" \
  --ozone-platform=x11 \
  --app="$URL" \
  --window-position="$AVATAR_X,$AVATAR_Y" \
  --window-size="$AVATAR_W,$AVATAR_H" \
  --no-first-run \
  --disable-session-crashed-bubble \
  --disable-infobars &
CHROMIUM_PID=$!

if command -v wmctrl >/dev/null 2>&1; then
  for _ in $(seq 1 80); do
    if DISPLAY="$DISPLAY" wmctrl -r 'Clara Avatar' -e "0,$AVATAR_X,$AVATAR_Y,$AVATAR_W,$AVATAR_H" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
fi

while kill -0 "$SERVER_PID" 2>/dev/null && kill -0 "$CHROMIUM_PID" 2>/dev/null; do
  sleep 1
done
