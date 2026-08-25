#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${ANDROID_SERIAL:-}" ]]; then
	echo "Set ANDROID_SERIAL to the explicitly selected phone." >&2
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
IS_EMULATOR="$($ADB -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r')"
if [[ "$IS_EMULATOR" == "1" && "${CLARA_PHONE_TEST_ALLOW_EMULATOR:-0}" != "1" ]]; then
	echo "The phone gate requires physical hardware. Use the disposable release gate for emulators." >&2
	exit 2
fi
DEVICE_MODEL="$($ADB -s "$ANDROID_SERIAL" shell getprop ro.product.model | tr -d '\r')"
if [[ -z "$DEVICE_MODEL" || "$DEVICE_MODEL" == *$'\n'* || "$DEVICE_MODEL" == *$'\r'* ]]; then
	echo "Could not read a safe Android model name." >&2
	exit 2
fi
if [[ -n "${CLARA_EXPECTED_PHONE_MODEL:-}" && "$DEVICE_MODEL" != "$CLARA_EXPECTED_PHONE_MODEL" ]]; then
	echo "Selected device model mismatch: expected $CLARA_EXPECTED_PHONE_MODEL, got $DEVICE_MODEL" >&2
	exit 2
fi

"$ADB" -s "$ANDROID_SERIAL" shell input keyevent KEYCODE_WAKEUP
KEYGUARD_STATE="$($ADB -s "$ANDROID_SERIAL" shell dumpsys window policy | tr -d '\r')"
if ! grep -Eq 'mKeyguardUnlocked= *true' <<<"$KEYGUARD_STATE"; then
	echo "Unlock the selected phone before running signed UI acceptance." >&2
	exit 2
fi

ORIGINAL_STAY_AWAKE="$($ADB -s "$ANDROID_SERIAL" shell settings get global stay_on_while_plugged_in | tr -d '\r')"
"$ADB" -s "$ANDROID_SERIAL" shell svc power stayon usb

cleanup() {
	if [[ "$ORIGINAL_STAY_AWAKE" == "null" ]]; then
		"$ADB" -s "$ANDROID_SERIAL" shell settings delete global stay_on_while_plugged_in >/dev/null 2>&1 || true
	elif [[ "$ORIGINAL_STAY_AWAKE" =~ ^[0-9]+$ ]]; then
		"$ADB" -s "$ANDROID_SERIAL" shell settings put global stay_on_while_plugged_in "$ORIGINAL_STAY_AWAKE" >/dev/null 2>&1 || true
	fi
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
}
trap cleanup EXIT

mint_pairing_payload() {
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/qr | jq -r .payload"
}

run_acceptance() {
	local payload="$1"
	local expected_route="$2"
	local encoded output
	case "$payload" in
		clara-pipe://v3\?*) ;;
		*)
			echo "Clara did not mint a v3 pairing payload." >&2
			return 1
			;;
	esac
	encoded="$(printf '%s' "$payload" | base64 -w0)"
	output="$(
		"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
			-e class "$TEST_CLASS" \
			-e pairingPayloadBase64 "$encoded" \
			-e expectedConnectionRoute "$expected_route" \
			"$RUNNER" 2>&1
	)"
	printf '%s\n' "$output"
	if [[ "$output" != *"OK (1 test)"* ]]; then
		echo "Signed phone acceptance failed for route $expected_route." >&2
		return 1
	fi
}

cd "$APP_DIR"
./scripts/package-release.sh
./gradlew --no-daemon :release-smoke:lintDebug :release-smoke:assembleDebug :release-smoke:assembleDebugAndroidTest
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke.test >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" install -r "$RELEASE_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$SMOKE_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$SMOKE_TEST_APK" >/dev/null

PAIRING_PAYLOAD="$(mint_pairing_payload)"
if [[ "$PAIRING_PAYLOAD" == *"host="* ]]; then
	echo "Clara pairing payload unexpectedly exposes a direct host." >&2
	exit 1
fi
run_acceptance "$PAIRING_PAYLOAD" "TOR"

echo "Signed phone acceptance passed on $DEVICE_MODEL ($ANDROID_SERIAL) through Tor"
echo "Clara remains installed and paired; only the temporary test helper was removed."
