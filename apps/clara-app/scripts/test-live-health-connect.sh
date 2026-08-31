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
HEALTH_STEPS=4242
if [[ -z "$ANDROID_SDK_ROOT" ]]; then
	echo "Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
	exit 2
fi
if [[ ! "$CLARA_USER_ID" =~ ^[a-zA-Z0-9_-]+$ ]]; then
	echo "CLARA_USER_ID contains unsupported characters." >&2
	exit 2
fi
if [[ "$ANDROID_SERIAL" != emulator-* ]]; then
	echo "The real Health Connect fixture is restricted to a disposable emulator." >&2
	exit 2
fi

ADB="$ANDROID_SDK_ROOT/platform-tools/adb"
APP_APK="$APP_DIR/ui/build/outputs/apk/debug/ui-debug.apk"
TEST_APK="$APP_DIR/ui/build/outputs/apk/androidTest/debug/ui-debug-androidTest.apk"
FIXTURE_APK="$APP_DIR/health-fixture/build/outputs/apk/debug/health-fixture-debug.apk"
FIXTURE_TEST_APK="$APP_DIR/health-fixture/build/outputs/apk/androidTest/debug/health-fixture-debug-androidTest.apk"
RUNNER="clara.app.test/androidx.test.runner.AndroidJUnitRunner"
TEST_CLASS="clara.app.ui.LiveHealthConnectInstrumentedTest"
WRITE_TEST="$TEST_CLASS#importsExternalOriginAndWritesReviewedClaraRecord"
REVOCATION_TEST="$TEST_CLASS#contractsAuthorityAfterPlatformRevocationAndPurgesRetainedCopies"
FIXTURE_RUNNER="clara.app.healthfixture.test/androidx.test.runner.AndroidJUnitRunner"
FIXTURE_CLASS="clara.app.healthfixture.HealthFixtureInstrumentedTest"
if [[ ! -x "$ADB" ]]; then
	echo "Android Debug Bridge is missing: $ADB" >&2
	exit 2
fi
if ! "$ADB" -s "$ANDROID_SERIAL" get-state >/dev/null 2>&1; then
	echo "Android device is not ready: $ANDROID_SERIAL" >&2
	exit 2
fi
if [[ "$($ADB -s "$ANDROID_SERIAL" shell getprop ro.build.version.sdk | tr -d '\r')" != "36" ]]; then
	echo "The live Health Connect acceptance requires the Android 16 (API 36) provider." >&2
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
EXTERNAL_CLIENT_RECORD_ID="clara-live-health-$(date +%s)-$RANDOM"
HEALTH_END_MILLIS="$(date +%s%3N)"
VERIFY_JOB=""
VERIFY_LOG=""

cleanup() {
	if [[ -n "$VERIFY_JOB" ]]; then
		kill "$VERIFY_JOB" >/dev/null 2>&1 || true
		wait "$VERIFY_JOB" >/dev/null 2>&1 || true
	fi
	if "$ADB" -s "$ANDROID_SERIAL" shell pm path clara.app.healthfixture >/dev/null 2>&1; then
		"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
			-e class "$FIXTURE_CLASS" \
			-e fixtureAction delete \
			-e clientRecordId "$EXTERNAL_CLIENT_RECORD_ID" \
			"$FIXTURE_RUNNER" >/dev/null 2>&1 || true
	fi
	"$ADB" -s "$ANDROID_SERIAL" shell am force-stop clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.healthfixture.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.healthfixture >/dev/null 2>&1 || true
	if [[ -n "$VERIFY_LOG" ]]; then
		rm -f -- "$VERIFY_LOG"
	fi
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); device_ids=\$(curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/devices | jq -r --arg label '$DEVICE_MODEL' --arg user '$CLARA_USER_ID' --argjson started '$REMOTE_STARTED_AT' '.devices[] | select(.label == \$label and .user == \$user and .createdAt >= \$started and (.revoked | not)) | .id'); for device_id in \$device_ids; do curl -fsS -X POST -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" \"http://127.0.0.1:3000/api/pipe/devices/\$device_id/revoke\" >/dev/null; done" \
		>/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$APP_DIR"
./gradlew --no-daemon \
	:health-fixture:assembleDebug \
	:health-fixture:assembleDebugAndroidTest \
	:ui:assembleDebug \
	:ui:assembleDebugAndroidTest
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.test >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.healthfixture.test >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.healthfixture >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$FIXTURE_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$FIXTURE_TEST_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" shell pm grant clara.app.healthfixture android.permission.health.READ_STEPS
"$ADB" -s "$ANDROID_SERIAL" shell pm grant clara.app.healthfixture android.permission.health.WRITE_STEPS
FIXTURE_OUTPUT="$(
	"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
		-e class "$FIXTURE_CLASS" \
		-e fixtureAction insert \
		-e clientRecordId "$EXTERNAL_CLIENT_RECORD_ID" \
		-e endMillis "$HEALTH_END_MILLIS" \
		-e count "$HEALTH_STEPS" \
		"$FIXTURE_RUNNER" 2>&1
)"
printf '%s\n' "$FIXTURE_OUTPUT"
if [[ "$FIXTURE_OUTPUT" != *"OK (1 test)"* ]]; then
	echo "The separate Health Connect data-origin fixture failed." >&2
	exit 1
fi

"$ADB" -s "$ANDROID_SERIAL" install -r -t "$APP_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$TEST_APK" >/dev/null
"$ADB" -s "$ANDROID_SERIAL" shell pm grant clara.app android.permission.POST_NOTIFICATIONS
"$ADB" -s "$ANDROID_SERIAL" shell pm grant clara.app android.permission.health.READ_STEPS
"$ADB" -s "$ANDROID_SERIAL" shell pm grant clara.app android.permission.health.READ_WEIGHT
"$ADB" -s "$ANDROID_SERIAL" shell pm grant clara.app android.permission.health.WRITE_WEIGHT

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
printf -v EXTERNAL_CLIENT_RECORD_ID_Q '%q' "$EXTERNAL_CLIENT_RECORD_ID"
VERIFY_LOG="$(mktemp)"
(
	ssh "$CLARA_SSH_TARGET" \
		"/usr/bin/podman exec --user aristath --env HOME=/var/home/aristath --env CLARA_HEALTH_DEVICE_LABEL=$DEVICE_MODEL_Q --env CLARA_HEALTH_USER='$CLARA_USER_ID' --env CLARA_HEALTH_STARTED_AT='$REMOTE_STARTED_AT' --env CLARA_HEALTH_EXTERNAL_RECORD=$EXTERNAL_CLIENT_RECORD_ID_Q --env CLARA_HEALTH_STEPS='$HEALTH_STEPS' -w /var/home/aristath/clara clara /usr/bin/node apps/clara-app/scripts/verify-live-health-connect.mjs"
) >"$VERIFY_LOG" 2>&1 &
VERIFY_JOB="$!"

OUTPUT="$(
	"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
		-e class "$WRITE_TEST" \
		-e pairingPayloadBase64 "$PAIRING_PAYLOAD_BASE64" \
		-e externalClientRecordId "$EXTERNAL_CLIENT_RECORD_ID" \
		-e expectedConnectionRoute CLOUDFLARE \
		"$RUNNER" 2>&1
)"
printf '%s\n' "$OUTPUT"
if [[ "$OUTPUT" != *"OK (1 test)"* ]]; then
	echo "Live Health Connect Android write acceptance failed." >&2
	exit 1
fi

# Runtime permission revocation kills the Android application by design. Keep
# it outside instrumentation, then prove the production app recovers its
# pairing and contracts Core authority after a clean process restart.
"$ADB" -s "$ANDROID_SERIAL" shell pm revoke clara.app android.permission.health.READ_STEPS
OUTPUT="$(
	"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
		-e class "$REVOCATION_TEST" \
		-e revocationPhase true \
		-e expectedConnectionRoute CLOUDFLARE \
		"$RUNNER" 2>&1
)"
printf '%s\n' "$OUTPUT"
if [[ "$OUTPUT" != *"OK (1 test)"* ]]; then
	echo "Live Health Connect Android revocation-recovery acceptance failed." >&2
	exit 1
fi
if ! wait "$VERIFY_JOB"; then
	cat "$VERIFY_LOG" >&2
	echo "Clara Core did not verify the real Health Connect lifecycle." >&2
	exit 1
fi
VERIFY_JOB=""
cat "$VERIFY_LOG"

echo "Live Android 16 Health Connect acceptance passed on $ANDROID_SERIAL through Clara"
