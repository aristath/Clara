#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${ANDROID_SERIAL:-}" ]]; then
	echo "Set ANDROID_SERIAL to an explicit emulator or disposable test device." >&2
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

ADB="$ANDROID_SDK_ROOT/platform-tools/adb"
APP_APK="$APP_DIR/ui/build/outputs/apk/debug/ui-debug.apk"
TEST_APK="$APP_DIR/ui/build/outputs/apk/androidTest/debug/ui-debug-androidTest.apk"
RUNNER="clara.app.test/androidx.test.runner.AndroidJUnitRunner"
TEST_CLASS="clara.app.ui.LiveClaraInstrumentedTest"
AUTOMATION_ONLY="${CLARA_LIVE_AUTOMATIONS_ONLY:-false}"
if [[ "$AUTOMATION_ONLY" != "true" && "$AUTOMATION_ONLY" != "false" ]]; then
	echo "CLARA_LIVE_AUTOMATIONS_ONLY must be true or false." >&2
	exit 2
fi

if [[ ! -x "$ADB" ]]; then
	echo "Android Debug Bridge is missing: $ADB" >&2
	exit 2
fi
if ! "$ADB" -s "$ANDROID_SERIAL" get-state >/dev/null 2>&1; then
	echo "Android device is not ready: $ANDROID_SERIAL" >&2
	exit 2
fi
DEVICE_MODEL="$($ADB -s "$ANDROID_SERIAL" shell getprop ro.product.model | tr -d '\r')"
if [[ ! "$DEVICE_MODEL" =~ ^[a-zA-Z0-9_.-]+$ ]]; then
	echo "Android model contains unsupported characters: $DEVICE_MODEL" >&2
	exit 2
fi
REMOTE_STARTED_AT="$(ssh "$CLARA_SSH_TARGET" 'date +%s%3N')"
if [[ ! "$REMOTE_STARTED_AT" =~ ^[0-9]+$ ]]; then
	echo "Could not read Clara's clock." >&2
	exit 2
fi
AUTOMATION_RULE_ID="$(cat /proc/sys/kernel/random/uuid)"
AUTOMATION_EVENT_ID="$(cat /proc/sys/kernel/random/uuid)"
AUTOMATION_VERIFY_JOB=""
AUTOMATION_VERIFY_LOG=""

cleanup() {
	if [[ -n "$AUTOMATION_VERIFY_JOB" ]]; then
		kill "$AUTOMATION_VERIFY_JOB" >/dev/null 2>&1 || true
		wait "$AUTOMATION_VERIFY_JOB" >/dev/null 2>&1 || true
	fi
	if [[ -n "$AUTOMATION_VERIFY_LOG" ]]; then
		rm -f -- "$AUTOMATION_VERIFY_LOG"
	fi
	ssh "$CLARA_SSH_TARGET" \
		"/usr/bin/podman exec --user aristath --env HOME=/var/home/aristath --env CLARA_AUTOMATION_MODE=cleanup --env CLARA_AUTOMATION_USER='$CLARA_USER_ID' --env CLARA_AUTOMATION_RULE_ID='$AUTOMATION_RULE_ID' --env CLARA_AUTOMATION_EVENT_ID='$AUTOMATION_EVENT_ID' -w /var/home/aristath/clara clara /usr/bin/node apps/clara-app/scripts/verify-live-automations.mjs" \
		>/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell am force-stop clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null 2>&1 || true
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); device_ids=\$(curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/devices | jq -r --arg label '$DEVICE_MODEL' --arg user '$CLARA_USER_ID' --argjson started '$REMOTE_STARTED_AT' '.devices[] | select(.label == \$label and .user == \$user and .createdAt >= \$started and (.revoked | not)) | .id'); for device_id in \$device_ids; do curl -fsS -X POST -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" \"http://127.0.0.1:3000/api/pipe/devices/\$device_id/revoke\" >/dev/null; done" \
		>/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$APP_DIR"
./gradlew --no-daemon :ui:assembleDebug :ui:assembleDebugAndroidTest
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$APP_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$TEST_APK" >/dev/null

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
printf -v DEVICE_MODEL_Q '%q' "$DEVICE_MODEL"
AUTOMATION_VERIFY_LOG="$(mktemp)"
(
	ssh "$CLARA_SSH_TARGET" \
		"/usr/bin/podman exec --user aristath --env HOME=/var/home/aristath --env CLARA_AUTOMATION_MODE=verify --env CLARA_AUTOMATION_DEVICE_LABEL=$DEVICE_MODEL_Q --env CLARA_AUTOMATION_USER='$CLARA_USER_ID' --env CLARA_AUTOMATION_STARTED_AT='$REMOTE_STARTED_AT' --env CLARA_AUTOMATION_RULE_ID='$AUTOMATION_RULE_ID' --env CLARA_AUTOMATION_EVENT_ID='$AUTOMATION_EVENT_ID' -w /var/home/aristath/clara clara /usr/bin/node apps/clara-app/scripts/verify-live-automations.mjs"
) >"$AUTOMATION_VERIFY_LOG" 2>&1 &
AUTOMATION_VERIFY_JOB="$!"

OUTPUT="$(
	"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
		-e class "$TEST_CLASS" \
		-e pairingPayloadBase64 "$PAIRING_PAYLOAD_BASE64" \
		-e claraUserId "$CLARA_USER_ID" \
		-e expectedConnectionRoute "CLOUDFLARE" \
		-e automationRuleId "$AUTOMATION_RULE_ID" \
		-e automationEventId "$AUTOMATION_EVENT_ID" \
		-e automationOnly "$AUTOMATION_ONLY" \
		"$RUNNER" 2>&1
)"
printf '%s\n' "$OUTPUT"
if [[ "$OUTPUT" != *"OK (1 test)"* ]]; then
	echo "Live Clara Android acceptance failed." >&2
	exit 1
fi
if ! wait "$AUTOMATION_VERIFY_JOB"; then
	cat "$AUTOMATION_VERIFY_LOG" >&2
	echo "Clara Core did not verify the live automation lifecycle." >&2
	exit 1
fi
AUTOMATION_VERIFY_JOB=""
cat "$AUTOMATION_VERIFY_LOG"

echo "Live Clara Android acceptance passed on $ANDROID_SERIAL for $CLARA_USER_ID through Clara"
