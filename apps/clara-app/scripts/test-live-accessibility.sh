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
if [[ -z "$ANDROID_SDK_ROOT" ]]; then
	echo "Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
	exit 2
fi
if [[ ! "$CLARA_USER_ID" =~ ^[a-zA-Z0-9_-]+$ ]]; then
	echo "CLARA_USER_ID contains unsupported characters." >&2
	exit 2
fi
if [[ "$ANDROID_SERIAL" != emulator-* ]]; then
	echo "The live accessibility acceptance resets Clara and must run on a disposable emulator." >&2
	exit 2
fi

ADB="$ANDROID_SDK_ROOT/platform-tools/adb"
APP_APK="$APP_DIR/ui/build/outputs/apk/debug/ui-debug.apk"
TEST_APK="$APP_DIR/ui/build/outputs/apk/androidTest/debug/ui-debug-androidTest.apk"
FIXTURE_APK="$APP_DIR/release-smoke/build/outputs/apk/debug/release-smoke-debug.apk"
RUNNER="clara.app.test/androidx.test.runner.AndroidJUnitRunner"
TEST_CLASS="clara.app.ui.accessibility.LiveAccessibilityInstrumentedTest"
APP_COMPONENT="clara.app/.system.accessibility.ClaraAccessibilityService"
FIXTURE_RECEIVER="clara.release.smoke/.TestNotificationReceiver"
if [[ ! -x "$ADB" ]]; then
	echo "Android Debug Bridge is missing: $ADB" >&2
	exit 2
fi
if ! "$ADB" -s "$ANDROID_SERIAL" get-state >/dev/null 2>&1; then
	echo "Android device is not ready: $ANDROID_SERIAL" >&2
	exit 2
fi
if [[ "$($ADB -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r')" != "1" ]]; then
	echo "The live accessibility acceptance requires a disposable emulator." >&2
	exit 2
fi

DEVICE_MODEL="$($ADB -s "$ANDROID_SERIAL" shell getprop ro.product.model | tr -d '\r')"
if [[ -z "$DEVICE_MODEL" || "$DEVICE_MODEL" == *$'\n'* || "$DEVICE_MODEL" == *$'\r'* ]]; then
	echo "Could not read a safe Android model name." >&2
	exit 2
fi
REMOTE_STARTED_AT="$(ssh "$CLARA_SSH_TARGET" 'date +%s%3N')"
if [[ ! "$REMOTE_STARTED_AT" =~ ^[0-9]+$ ]]; then
	echo "Could not read Clara's clock." >&2
	exit 2
fi
PREVIOUS_SERVICES="$($ADB -s "$ANDROID_SERIAL" shell settings get secure enabled_accessibility_services | tr -d '\r')"
PREVIOUS_ENABLED="$($ADB -s "$ANDROID_SERIAL" shell settings get secure accessibility_enabled | tr -d '\r')"
if [[ "$PREVIOUS_SERVICES" != "null" && -n "$PREVIOUS_SERVICES" && ! "$PREVIOUS_SERVICES" =~ ^[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+(:[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+)*$ ]]; then
	PREVIOUS_SERVICES="null"
fi
if [[ "$PREVIOUS_ENABLED" != "0" && "$PREVIOUS_ENABLED" != "1" ]]; then
	PREVIOUS_ENABLED="0"
fi
VERIFY_JOB=""
VERIFY_LOG=""

cleanup() {
	if [[ -n "$VERIFY_JOB" ]]; then
		kill "$VERIFY_JOB" >/dev/null 2>&1 || true
		wait "$VERIFY_JOB" >/dev/null 2>&1 || true
	fi
	"$ADB" -s "$ANDROID_SERIAL" shell am broadcast -n "$FIXTURE_RECEIVER" --es op accessibility_reset >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell am force-stop clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
	if [[ -z "$PREVIOUS_SERVICES" || "$PREVIOUS_SERVICES" == "null" ]]; then
		"$ADB" -s "$ANDROID_SERIAL" shell settings delete secure enabled_accessibility_services >/dev/null 2>&1 || true
	else
		"$ADB" -s "$ANDROID_SERIAL" shell settings put secure enabled_accessibility_services "$PREVIOUS_SERVICES" >/dev/null 2>&1 || true
	fi
	"$ADB" -s "$ANDROID_SERIAL" shell settings put secure accessibility_enabled "$PREVIOUS_ENABLED" >/dev/null 2>&1 || true
	if [[ -n "$VERIFY_LOG" ]]; then
		rm -f -- "$VERIFY_LOG"
	fi
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); device_ids=\$(curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/devices | jq -r --arg label '$DEVICE_MODEL' --arg user '$CLARA_USER_ID' --argjson started '$REMOTE_STARTED_AT' '.devices[] | select(.label == \$label and .user == \$user and .createdAt >= \$started and (.revoked | not)) | .id'); for device_id in \$device_ids; do curl -fsS -X POST -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" \"http://127.0.0.1:3000/api/pipe/devices/\$device_id/revoke\" >/dev/null; done" \
		>/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$APP_DIR"
./gradlew --no-daemon :ui:assembleDebug :ui:assembleDebugAndroidTest :release-smoke:assembleDebug
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.test >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$APP_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$TEST_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$FIXTURE_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" shell pm grant clara.app android.permission.POST_NOTIFICATIONS
"$ADB" -s "$ANDROID_SERIAL" shell am broadcast -n "$FIXTURE_RECEIVER" --es op accessibility_reset >/dev/null

ENABLED_SERVICES="$APP_COMPONENT"
if [[ -n "$PREVIOUS_SERVICES" && "$PREVIOUS_SERVICES" != "null" && ":$PREVIOUS_SERVICES:" != *":$APP_COMPONENT:"* ]]; then
	ENABLED_SERVICES="$PREVIOUS_SERVICES:$APP_COMPONENT"
fi
"$ADB" -s "$ANDROID_SERIAL" shell settings put secure enabled_accessibility_services "$ENABLED_SERVICES"
"$ADB" -s "$ANDROID_SERIAL" shell settings put secure accessibility_enabled 1
deadline=$((SECONDS + 15))
until "$ADB" -s "$ANDROID_SERIAL" shell dumpsys accessibility | grep -Fq "clara.app.system.accessibility.ClaraAccessibilityService"; do
	if ((SECONDS >= deadline)); then
		echo "Clara's accessibility service did not connect." >&2
		exit 1
	fi
	sleep 0.25
done

PAIRING_PAYLOAD="$(
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/qr | jq -r .payload"
)"
case "$PAIRING_PAYLOAD" in
	clara-pipe://v3\?*) ;;
	*)
		echo "Clara did not mint a v3 pairing payload." >&2
		exit 1
		;;
esac
if [[ "$PAIRING_PAYLOAD" == *"host="* ]]; then
	echo "Clara pairing payload unexpectedly exposes a direct host." >&2
	exit 1
fi
PAIRING_PAYLOAD_BASE64="$(printf '%s' "$PAIRING_PAYLOAD" | base64 -w0)"
printf -v DEVICE_MODEL_Q '%q' "$DEVICE_MODEL"
VERIFY_LOG="$(mktemp)"
(
	ssh "$CLARA_SSH_TARGET" \
		"/usr/bin/podman exec --user aristath --env HOME=/var/home/aristath --env CLARA_ACCESSIBILITY_DEVICE_LABEL=$DEVICE_MODEL_Q --env CLARA_ACCESSIBILITY_USER='$CLARA_USER_ID' --env CLARA_ACCESSIBILITY_STARTED_AT='$REMOTE_STARTED_AT' -w /var/home/aristath/clara clara /usr/bin/node apps/clara-app/scripts/verify-live-accessibility.mjs"
) >"$VERIFY_LOG" 2>&1 &
VERIFY_JOB="$!"

OUTPUT="$(
	"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
		-e class "$TEST_CLASS" \
		-e liveAccessibility true \
		-e pairingPayloadBase64 "$PAIRING_PAYLOAD_BASE64" \
		-e expectedConnectionRoute TOR \
		"$RUNNER" 2>&1
)"
printf '%s\n' "$OUTPUT"
if [[ "$OUTPUT" != *"OK (1 test)"* ]]; then
	if [[ -s "$VERIFY_LOG" ]]; then
		cat "$VERIFY_LOG" >&2
	fi
	echo "Live accessibility Android acceptance failed." >&2
	exit 1
fi
FIXTURE_STATUS="$($ADB -s "$ANDROID_SERIAL" shell am broadcast -n "$FIXTURE_RECEIVER" --es op accessibility_status | tr -d '\r')"
if [[ "$FIXTURE_STATUS" != *"clicked=true"* ]]; then
	echo "The separately installed accessibility fixture was not changed." >&2
	exit 1
fi
if ! wait "$VERIFY_JOB"; then
	cat "$VERIFY_LOG" >&2
	echo "Clara Core did not verify the accessibility lifecycle." >&2
	exit 1
fi
VERIFY_JOB=""
cat "$VERIFY_LOG"

echo "Live Android accessibility acceptance passed on $ANDROID_SERIAL through Tor"
