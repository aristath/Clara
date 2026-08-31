#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${ANDROID_SERIAL:-}" ]]; then
	echo "Set ANDROID_SERIAL to an explicit disposable emulator." >&2
	exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
ANDROID_SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
CLARA_SSH_TARGET="${CLARA_SSH_TARGET:-user-1@clara.local}"
CLARA_USER_ID="${CLARA_USER_ID:-user-1}"
SMOKE_COMMAND="${CLARA_RELEASE_SMOKE_COMMAND:-call}"
if [[ -z "$ANDROID_SDK_ROOT" ]]; then
	echo "Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
	exit 2
fi
if [[ ! "$CLARA_USER_ID" =~ ^[a-zA-Z0-9_-]+$ ]]; then
	echo "CLARA_USER_ID contains unsupported characters." >&2
	exit 2
fi
if [[ "$SMOKE_COMMAND" != "call" && "$SMOKE_COMMAND" != "message" && "$SMOKE_COMMAND" != "timer" && "$SMOKE_COMMAND" != "volume" && "$SMOKE_COMMAND" != "clipboard" && "$SMOKE_COMMAND" != "document" ]]; then
	echo "CLARA_RELEASE_SMOKE_COMMAND must be call, message, timer, volume, clipboard, or document." >&2
	exit 2
fi

ADB="$ANDROID_SDK_ROOT/platform-tools/adb"
SMOKE_APK="$APP_DIR/release-smoke/build/outputs/apk/debug/release-smoke-debug.apk"
SMOKE_TEST_APK="$APP_DIR/release-smoke/build/outputs/apk/androidTest/debug/release-smoke-debug-androidTest.apk"
RUNNER="clara.release.smoke.test/androidx.test.runner.AndroidJUnitRunner"
TEST_CLASS="clara.release.smoke.SignedReleaseClaraTest"

if [[ ! -x "$ADB" ]]; then
	echo "Android Debug Bridge is missing: $ADB" >&2
	exit 2
fi
if ! "$ADB" -s "$ANDROID_SERIAL" get-state >/dev/null 2>&1; then
	echo "Android device is not ready: $ANDROID_SERIAL" >&2
	exit 2
fi
if [[ "$($ADB -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r')" != "1" ]]; then
	echo "The signed release gate clears Clara data and must run on a disposable emulator." >&2
	exit 2
fi
DEVICE_MODEL="$($ADB -s "$ANDROID_SERIAL" shell getprop ro.product.model | tr -d '\r')"
if [[ ! "$DEVICE_MODEL" =~ ^[a-zA-Z0-9_.-]+$ ]]; then
	echo "Android model contains unsupported characters: $DEVICE_MODEL" >&2
	exit 2
fi
CLOCK_PACKAGE=""
MESSAGE_PACKAGE=""
if [[ "$SMOKE_COMMAND" == "timer" ]]; then
	CLOCK_PACKAGE="$($ADB -s "$ANDROID_SERIAL" shell cmd package resolve-activity --brief -a android.intent.action.SET_TIMER --ei android.intent.extra.alarm.LENGTH 60 | tr -d '\r' | tail -1 | cut -d/ -f1)"
	if [[ ! "$CLOCK_PACKAGE" =~ ^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$ ]]; then
		echo "No safe Android clock handler is available: $CLOCK_PACKAGE" >&2
		exit 2
	fi
fi
if [[ "$SMOKE_COMMAND" == "message" ]]; then
	MESSAGE_PACKAGE="$($ADB -s "$ANDROID_SERIAL" shell cmd package resolve-activity --brief -a android.intent.action.SENDTO -d 'smsto:+306900000000' | tr -d '\r' | tail -1 | cut -d/ -f1)"
	if [[ ! "$MESSAGE_PACKAGE" =~ ^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$ ]]; then
		echo "No safe Android messaging handler is available: $MESSAGE_PACKAGE" >&2
		exit 2
	fi
fi
REMOTE_STARTED_AT="$(ssh "$CLARA_SSH_TARGET" 'date +%s%3N')"
if [[ ! "$REMOTE_STARTED_AT" =~ ^[0-9]+$ ]]; then
	echo "Could not read Clara's clock." >&2
	exit 2
fi
COMMAND_JOB=""
COMMAND_LOG=""
CHAT_FIXTURE_ID=""
CHAT_FIXTURE_NAME="Android release smoke chat $REMOTE_STARTED_AT"
CHAT_FIXTURE_MESSAGE="Signed release cached conversation $REMOTE_STARTED_AT"
READY_MARKER="/data/local/tmp/clara-release-smoke-ready"
NAVIGATION_DONE_MARKER="/data/local/tmp/clara-release-smoke-navigation-done"

cleanup() {
	if [[ -n "$COMMAND_JOB" ]]; then
		kill "$COMMAND_JOB" >/dev/null 2>&1 || true
		wait "$COMMAND_JOB" >/dev/null 2>&1 || true
	fi
	if [[ -n "$COMMAND_LOG" ]]; then
		rm -f -- "$COMMAND_LOG"
	fi
	"$ADB" -s "$ANDROID_SERIAL" shell rm -f -- "$READY_MARKER" "$NAVIGATION_DONE_MARKER" >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell am force-stop clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
	if [[ -n "$CLOCK_PACKAGE" ]]; then
		"$ADB" -s "$ANDROID_SERIAL" shell pm clear "$CLOCK_PACKAGE" >/dev/null 2>&1 || true
	fi
	if [[ -n "$CHAT_FIXTURE_ID" ]]; then
		ssh "$CLARA_SSH_TARGET" \
			"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -X DELETE -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/sessions/$CHAT_FIXTURE_ID >/dev/null" \
			>/dev/null 2>&1 || true
	fi
	ssh "$CLARA_SSH_TARGET" \
		"rm -f /var/home/aristath/.clara/release-smoke/document.txt; rmdir /var/home/aristath/.clara/release-smoke 2>/dev/null || true; service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); device_ids=\$(curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/devices | jq -r --arg label '$DEVICE_MODEL' --arg user '$CLARA_USER_ID' --argjson started '$REMOTE_STARTED_AT' '.devices[] | select(.label == \$label and .user == \$user and .createdAt >= \$started and (.revoked | not)) | .id'); for device_id in \$device_ids; do curl -fsS -X POST -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" \"http://127.0.0.1:3000/api/pipe/devices/\$device_id/revoke\" >/dev/null; done" \
		>/dev/null 2>&1 || true
}
trap cleanup EXIT

CHAT_FIXTURE_JSON="$(
	jq -nc --arg name "$CHAT_FIXTURE_NAME" '{name: $name}' |
		ssh "$CLARA_SSH_TARGET" \
			'service_token=$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -H "content-type: application/json" -H "x-clara-service-token: $service_token" -H "x-clara-service-user: '"$CLARA_USER_ID"'" --data-binary @- http://127.0.0.1:3000/api/sessions'
)"
CHAT_FIXTURE_ID="$(jq -er '.id' <<<"$CHAT_FIXTURE_JSON")"
if [[ ! "$CHAT_FIXTURE_ID" =~ ^[0-9a-fA-F-]{36}$ ]]; then
	echo "Clara returned an invalid release-smoke chat id: $CHAT_FIXTURE_ID" >&2
	exit 1
fi
jq -nc --arg role user --arg content "$CHAT_FIXTURE_MESSAGE" '{role: $role, content: $content}' |
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -H 'content-type: application/json' -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" --data-binary @- http://127.0.0.1:3000/api/sessions/$CHAT_FIXTURE_ID/messages" \
		>/dev/null

cd "$APP_DIR"
if [[ -n "$CLOCK_PACKAGE" ]]; then
	"$ADB" -s "$ANDROID_SERIAL" shell pm clear "$CLOCK_PACKAGE" >/dev/null
fi
./scripts/package-release.sh
VERSION_NAME="$(jq -er '.elements[0].versionName' "$APP_DIR/ui/build/outputs/apk/release/output-metadata.json")"
RELEASE_APK="$APP_DIR/dist/Clara-$VERSION_NAME.apk"
./gradlew --no-daemon :release-smoke:lintDebug :release-smoke:assembleDebug :release-smoke:assembleDebugAndroidTest
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" install "$RELEASE_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -t "$SMOKE_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -t "$SMOKE_TEST_APK" >/dev/null

PAIRING_PAYLOAD="$(
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/qr | jq -r .payload"
)"
case "$PAIRING_PAYLOAD" in
	clara-pipe://v4\?*) ;;
	*)
		echo "Clara did not mint a v4 pairing payload." >&2
		exit 1
		;;
esac
if [[ "$PAIRING_PAYLOAD" == *"host="* ]]; then
	echo "Clara pairing payload unexpectedly exposes a direct host." >&2
	exit 1
fi
PAIRING_PAYLOAD_BASE64="$(printf '%s' "$PAIRING_PAYLOAD" | base64 -w0)"

COMMAND_LOG="$(mktemp)"
"$ADB" -s "$ANDROID_SERIAL" shell rm -f -- "$READY_MARKER" "$NAVIGATION_DONE_MARKER"
(
	deadline=$((SECONDS + 240))
	until "$ADB" -s "$ANDROID_SERIAL" shell test -f "$NAVIGATION_DONE_MARKER"; do
		if ((SECONDS >= deadline)); then
			echo "The signed app did not finish navigation acceptance in time." >&2
			exit 1
		fi
		sleep 0.25
	done
	ssh "$CLARA_SSH_TARGET" \
		"/usr/bin/podman exec --user aristath --env HOME=/var/home/aristath --env CLARA_SMOKE_DEVICE_LABEL='$DEVICE_MODEL' --env CLARA_SMOKE_USER='$CLARA_USER_ID' --env CLARA_SMOKE_STARTED_AT='$REMOTE_STARTED_AT' --env CLARA_SMOKE_COMMAND='$SMOKE_COMMAND' -w /var/home/aristath/clara clara /usr/bin/node apps/clara-app/scripts/queue-release-smoke-command.mjs"
) >"$COMMAND_LOG" 2>&1 &
COMMAND_JOB="$!"

INSTRUMENTATION_ARGS=(
	-e class "$TEST_CLASS"
	-e pairingPayloadBase64 "$PAIRING_PAYLOAD_BASE64"
	-e expectedConnectionRoute "CLOUDFLARE"
	-e expectedVersionName "$VERSION_NAME"
	-e handoffKind "$SMOKE_COMMAND"
	-e expectedChatNameBase64 "$(printf '%s' "$CHAT_FIXTURE_NAME" | base64 -w0)"
	-e expectedChatMessageBase64 "$(printf '%s' "$CHAT_FIXTURE_MESSAGE" | base64 -w0)"
)
if [[ -n "$CLOCK_PACKAGE" ]]; then
	INSTRUMENTATION_ARGS+=(-e expectedClockPackage "$CLOCK_PACKAGE")
fi
if [[ -n "$MESSAGE_PACKAGE" ]]; then
	INSTRUMENTATION_ARGS+=(-e expectedMessagingPackage "$MESSAGE_PACKAGE")
fi
OUTPUT="$(
	"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
		"${INSTRUMENTATION_ARGS[@]}" \
		"$RUNNER" 2>&1
)"
printf '%s\n' "$OUTPUT"
if [[ "$OUTPUT" != *"OK (1 test)"* ]]; then
	if [[ -s "$COMMAND_LOG" ]]; then
		cat "$COMMAND_LOG" >&2
	fi
	echo "Signed release acceptance failed." >&2
	exit 1
fi
if ! wait "$COMMAND_JOB"; then
	cat "$COMMAND_LOG" >&2
	echo "Signed release command round-trip failed." >&2
	exit 1
fi
COMMAND_JOB=""
cat "$COMMAND_LOG"

echo "Signed optimized release acceptance passed on $ANDROID_SERIAL through Clara"
