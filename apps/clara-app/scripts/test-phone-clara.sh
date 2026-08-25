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

cleanup() {
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
}
trap cleanup EXIT

mint_pairing_payload() {
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/qr | jq -r .payload"
}

force_tor_payload() {
	local payload="$1"
	if [[ "$payload" =~ ^(.*[?\&]host=)([^\&]+)(.*)$ ]]; then
		printf '%s' "${BASH_REMATCH[1]}127.0.0.1${BASH_REMATCH[3]}"
	else
		echo "Clara pairing payload has no LAN host to disable." >&2
		return 1
	fi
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
if [[ "$CLARA_TEST_ROUTE" == "tor" ]]; then
	PAIRING_PAYLOAD="$(force_tor_payload "$PAIRING_PAYLOAD")"
fi
run_acceptance "$PAIRING_PAYLOAD" "$EXPECTED_CONNECTION_ROUTE"

if [[ "$CLARA_TEST_ROUTE" == "tor" ]]; then
	echo "Forced Tor passed; restoring and verifying Clara's normal LAN-to-Tor route ladder."
	run_acceptance "$(mint_pairing_payload)" "LAN_V4"
fi

echo "Signed phone acceptance passed on $DEVICE_MODEL ($ANDROID_SERIAL) over $CLARA_TEST_ROUTE"
echo "Clara remains installed and paired; only the temporary test helper was removed."
