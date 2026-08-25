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
CLARA_TEST_ROUTE="${CLARA_TEST_ROUTE:-lan}"
if [[ -z "$ANDROID_SDK_ROOT" ]]; then
	echo "Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
	exit 2
fi
if [[ ! "$CLARA_USER_ID" =~ ^[a-zA-Z0-9_-]+$ ]]; then
	echo "CLARA_USER_ID contains unsupported characters." >&2
	exit 2
fi
case "$CLARA_TEST_ROUTE" in
	lan) EXPECTED_CONNECTION_ROUTE="LAN_V4" ;;
	tor) EXPECTED_CONNECTION_ROUTE="TOR" ;;
	*)
		echo "CLARA_TEST_ROUTE must be either lan or tor." >&2
		exit 2
		;;
esac

ADB="$ANDROID_SDK_ROOT/platform-tools/adb"
RELEASE_APK="$APP_DIR/dist/Clara-2026.8.25.apk"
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
REMOTE_STARTED_AT="$(ssh "$CLARA_SSH_TARGET" 'date +%s%3N')"
if [[ ! "$REMOTE_STARTED_AT" =~ ^[0-9]+$ ]]; then
	echo "Could not read Clara's clock." >&2
	exit 2
fi

cleanup() {
	"$ADB" -s "$ANDROID_SERIAL" shell am force-stop clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); device_ids=\$(curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/devices | jq -r --arg label '$DEVICE_MODEL' --arg user '$CLARA_USER_ID' --argjson started '$REMOTE_STARTED_AT' '.devices[] | select(.label == \$label and .user == \$user and .createdAt >= \$started and (.revoked | not)) | .id'); for device_id in \$device_ids; do curl -fsS -X POST -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" \"http://127.0.0.1:3000/api/pipe/devices/\$device_id/revoke\" >/dev/null; done" \
		>/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$APP_DIR"
./scripts/package-release.sh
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
	clara-pipe://v3\?*) ;;
	*)
		echo "Clara did not mint a v3 pairing payload." >&2
		exit 1
		;;
esac
if [[ "$CLARA_TEST_ROUTE" == "tor" ]]; then
	if [[ "$PAIRING_PAYLOAD" =~ ^(.*[?\&]host=)([^\&]+)(.*)$ ]]; then
		PAIRING_PAYLOAD="${BASH_REMATCH[1]}127.0.0.1${BASH_REMATCH[3]}"
	else
		echo "Clara pairing payload has no LAN host to disable." >&2
		exit 1
	fi
fi
PAIRING_PAYLOAD_BASE64="$(printf '%s' "$PAIRING_PAYLOAD" | base64 -w0)"

OUTPUT="$(
	"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
		-e class "$TEST_CLASS" \
		-e pairingPayloadBase64 "$PAIRING_PAYLOAD_BASE64" \
		-e expectedConnectionRoute "$EXPECTED_CONNECTION_ROUTE" \
		"$RUNNER" 2>&1
)"
printf '%s\n' "$OUTPUT"
if [[ "$OUTPUT" != *"OK (1 test)"* ]]; then
	echo "Signed release acceptance failed." >&2
	exit 1
fi

echo "Signed optimized release acceptance passed on $ANDROID_SERIAL over $CLARA_TEST_ROUTE"
