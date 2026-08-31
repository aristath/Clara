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
BACKGROUND_SETTLE_SECONDS="${CLARA_PHONE_BACKGROUND_SETTLE_SECONDS:-300}"
BACKGROUND_TIMEOUT_SECONDS="${CLARA_PHONE_BACKGROUND_TIMEOUT_SECONDS:-2700}"
if [[ -z "$ANDROID_SDK_ROOT" ]]; then
	echo "Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
	exit 2
fi
if [[ ! "$CLARA_USER_ID" =~ ^[a-zA-Z0-9_-]+$ ]]; then
	echo "CLARA_USER_ID contains unsupported characters." >&2
	exit 2
fi
if [[ ! "$BACKGROUND_SETTLE_SECONDS" =~ ^[0-9]+$ ]] || ((BACKGROUND_SETTLE_SECONDS > 900)); then
	echo "CLARA_PHONE_BACKGROUND_SETTLE_SECONDS must be an integer from 0 to 900." >&2
	exit 2
fi
if [[ ! "$BACKGROUND_TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] || ((BACKGROUND_TIMEOUT_SECONDS < 60 || BACKGROUND_TIMEOUT_SECONDS > 5400)); then
	echo "CLARA_PHONE_BACKGROUND_TIMEOUT_SECONDS must be an integer from 60 to 5400." >&2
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
PAGE_SIZE="$($ADB -s "$ANDROID_SERIAL" shell getconf PAGE_SIZE | tr -d '\r')"
if [[ "$PAGE_SIZE" != "4096" && "$PAGE_SIZE" != "16384" ]]; then
	echo "Unsupported or unreadable Android memory page size: $PAGE_SIZE" >&2
	exit 1
fi
COMMAND_JOB=""
COMMAND_LOG=""
BACKGROUND_JOB=""
BACKGROUND_LOG=""
ORIGINAL_STAY_AWAKE=""
INTERACTIVE_POWER_HELD=0
NAVIGATION_DONE_MARKER="/data/local/tmp/clara-release-smoke-navigation-done"

restore_interactive_power() {
	if ((INTERACTIVE_POWER_HELD == 0)); then
		return
	fi
	"$ADB" -s "$ANDROID_SERIAL" shell settings put global stay_on_while_plugged_in "$ORIGINAL_STAY_AWAKE" >/dev/null 2>&1 || true
	INTERACTIVE_POWER_HELD=0
}

cleanup() {
	restore_interactive_power
	if [[ -n "$COMMAND_JOB" ]]; then
		kill "$COMMAND_JOB" >/dev/null 2>&1 || true
		wait "$COMMAND_JOB" >/dev/null 2>&1 || true
	fi
	if [[ -n "$COMMAND_LOG" ]]; then
		rm -f -- "$COMMAND_LOG"
	fi
	if [[ -n "$BACKGROUND_JOB" ]]; then
		kill "$BACKGROUND_JOB" >/dev/null 2>&1 || true
		wait "$BACKGROUND_JOB" >/dev/null 2>&1 || true
	fi
	if [[ -n "$BACKGROUND_LOG" ]]; then
		rm -f -- "$BACKGROUND_LOG"
	fi
	"$ADB" -s "$ANDROID_SERIAL" shell rm -f -- "$NAVIGATION_DONE_MARKER" >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.release.smoke >/dev/null 2>&1 || true
}
trap cleanup EXIT

prepare_interactive_phone() {
	local policy
	"$ADB" -s "$ANDROID_SERIAL" shell input keyevent KEYCODE_WAKEUP
	"$ADB" -s "$ANDROID_SERIAL" shell wm dismiss-keyguard
	sleep 1
	policy="$("$ADB" -s "$ANDROID_SERIAL" shell dumpsys window policy | tr -d '\r')"
	if [[ "$policy" != *"mKeyguardUnlocked=  true"* && "$policy" != *"mKeyguardUnlocked=true"* ]]; then
		echo "Unlock the selected phone before running the physical acceptance gate." >&2
		return 1
	fi
	ORIGINAL_STAY_AWAKE="$("$ADB" -s "$ANDROID_SERIAL" shell settings get global stay_on_while_plugged_in | tr -d '\r')"
	if [[ ! "$ORIGINAL_STAY_AWAKE" =~ ^[0-9]+$ ]]; then
		echo "Could not read Android's current stay-awake setting safely." >&2
		return 1
	fi
	INTERACTIVE_POWER_HELD=1
	"$ADB" -s "$ANDROID_SERIAL" shell settings put global stay_on_while_plugged_in 7
}

prepare_interactive_phone
REMOTE_STARTED_AT="$(ssh "$CLARA_SSH_TARGET" 'date +%s%3N')"
if [[ ! "$REMOTE_STARTED_AT" =~ ^[0-9]+$ ]]; then
	echo "Could not read Clara's clock." >&2
	exit 2
fi

mint_pairing_payload() {
	ssh "$CLARA_SSH_TARGET" \
		"service_token=\$(jq -r .token /var/home/aristath/.clara/shared/service-auth.json); curl -fsS -H \"x-clara-service-token: \$service_token\" -H \"x-clara-service-user: $CLARA_USER_ID\" http://127.0.0.1:3000/api/pipe/qr | jq -r .payload"
}

run_acceptance() {
	local payload="$1"
	local expected_route="$2"
	local expected_version="$3"
	local encoded output
	case "$payload" in
		clara-pipe://v4\?*) ;;
		*)
			echo "Clara did not mint a v4 pairing payload." >&2
			return 1
			;;
	esac
	encoded="$(printf '%s' "$payload" | base64 -w0)"
	output="$(
		"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
			-e class "$TEST_CLASS" \
			-e pairingPayloadBase64 "$encoded" \
			-e expectedConnectionRoute "$expected_route" \
			-e expectedVersionName "$expected_version" \
			"$RUNNER" 2>&1
	)"
	printf '%s\n' "$output"
	if [[ "$output" != *"OK (1 test)"* ]]; then
		echo "Signed phone acceptance failed for route $expected_route." >&2
		return 1
	fi
}

require_inactive_background_delivery() {
	local title="Clara background acceptance $REMOTE_STARTED_AT"
	local title_q timeout_ms notification_dump jobs_dump services_dump standby_bucket background_appop
	local queued_deadline delivery_deadline notification_seen=0

	"$ADB" -s "$ANDROID_SERIAL" shell input keyevent KEYCODE_HOME
	sleep 3
	services_dump="$("$ADB" -s "$ANDROID_SERIAL" shell dumpsys activity services clara.app)"
	if [[ "$services_dump" == *"clara.app.system.service.DataSyncService"* ]]; then
		echo "Clara's live Clara service is still running while inactive. Disable Keep Clara connected and rerun the phone gate." >&2
		return 1
	fi
	jobs_dump="$("$ADB" -s "$ANDROID_SERIAL" shell dumpsys jobscheduler clara.app 2>&1)"
	if [[ "$jobs_dump" != *"androidx.work.impl.background.systemjob.SystemJobService"* ]]; then
		echo "Android did not retain Clara's WorkManager scheduler after pairing." >&2
		printf '%s\n' "$jobs_dump" >&2
		return 1
	fi
	standby_bucket="$("$ADB" -s "$ANDROID_SERIAL" shell am get-standby-bucket clara.app 2>&1 | tr -d '\r' || true)"
	background_appop="$("$ADB" -s "$ANDROID_SERIAL" shell cmd appops get clara.app RUN_ANY_IN_BACKGROUND 2>&1 | tr -d '\r' || true)"
	echo "Physical environment: page_size=$PAGE_SIZE standby_bucket=$standby_bucket"
	echo "Background app-op: $background_appop"

	if ((BACKGROUND_SETTLE_SECONDS > 0)); then
		echo "Waiting ${BACKGROUND_SETTLE_SECONDS}s for opportunistic catch-up to settle before the periodic-only probe"
		local settle_deadline=$((SECONDS + BACKGROUND_SETTLE_SECONDS))
		while ((SECONDS < settle_deadline)); do
			services_dump="$("$ADB" -s "$ANDROID_SERIAL" shell dumpsys activity services clara.app)"
			if [[ "$services_dump" == *"clara.app.system.service.DataSyncService"* ]]; then
				echo "Clara unexpectedly started a persistent live service while inactive." >&2
				return 1
			fi
			sleep 5
		done
	fi

	BACKGROUND_LOG="$(mktemp)"
	printf -v title_q '%q' "$title"
	timeout_ms=$((BACKGROUND_TIMEOUT_SECONDS * 1000))
	(
		ssh "$CLARA_SSH_TARGET" \
			"/usr/bin/podman exec --user aristath --env HOME=/var/home/aristath --env CLARA_BACKGROUND_SMOKE_DEVICE_LABEL=$DEVICE_MODEL_Q --env CLARA_BACKGROUND_SMOKE_USER='$CLARA_USER_ID' --env CLARA_BACKGROUND_SMOKE_STARTED_AT='$REMOTE_STARTED_AT' --env CLARA_BACKGROUND_SMOKE_TITLE=$title_q --env CLARA_BACKGROUND_SMOKE_TIMEOUT_MS='$timeout_ms' -w /var/home/aristath/clara clara /usr/bin/node apps/clara-app/scripts/queue-phone-background-smoke.mjs"
	) >"$BACKGROUND_LOG" 2>&1 &
	BACKGROUND_JOB="$!"
	queued_deadline=$((SECONDS + 120))
	until grep -Fq '"event":"queued"' "$BACKGROUND_LOG"; do
		if ! kill -0 "$BACKGROUND_JOB" >/dev/null 2>&1; then
			wait "$BACKGROUND_JOB" || true
			cat "$BACKGROUND_LOG" >&2
			echo "Could not queue the inactive-phone notification probe." >&2
			return 1
		fi
		if ((SECONDS >= queued_deadline)); then
			echo "Clara Core did not queue the inactive-phone notification probe in time." >&2
			return 1
		fi
		sleep 0.25
	done

	echo "Phone remains inactive; waiting up to ${BACKGROUND_TIMEOUT_SECONDS}s for WorkManager delivery through Clara"
	delivery_deadline=$((SECONDS + BACKGROUND_TIMEOUT_SECONDS))
	while ((SECONDS < delivery_deadline)); do
		notification_dump="$("$ADB" -s "$ANDROID_SERIAL" shell dumpsys notification --noredact)"
		if [[ "$notification_dump" == *"$title"* ]]; then
			notification_seen=1
			break
		fi
		if ! kill -0 "$BACKGROUND_JOB" >/dev/null 2>&1; then
			wait "$BACKGROUND_JOB" || true
			cat "$BACKGROUND_LOG" >&2
			echo "The background probe ended before Android posted its notification." >&2
			return 1
		fi
		sleep 5
	done
	if ((notification_seen == 0)); then
		cat "$BACKGROUND_LOG" >&2
		echo "Nothing OS did not deliver Clara's inactive-app notification before the deadline." >&2
		return 1
	fi
	if ! wait "$BACKGROUND_JOB"; then
		cat "$BACKGROUND_LOG" >&2
		echo "The phone displayed the notification but did not acknowledge it to Clara Core." >&2
		return 1
	fi
	BACKGROUND_JOB=""
	cat "$BACKGROUND_LOG"
	echo "Inactive-app WorkManager delivery and Core acknowledgement passed through Clara"
}

cd "$APP_DIR"
./scripts/package-release.sh
VERSION_NAME="$(jq -er '.elements[0].versionName' "$APP_DIR/ui/build/outputs/apk/release/output-metadata.json")"
RELEASE_APK="$APP_DIR/dist/Clara-$VERSION_NAME.apk"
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
printf -v DEVICE_MODEL_Q '%q' "$DEVICE_MODEL"
COMMAND_LOG="$(mktemp)"
"$ADB" -s "$ANDROID_SERIAL" shell rm -f -- "$NAVIGATION_DONE_MARKER"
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
		"/usr/bin/podman exec --user aristath --env HOME=/var/home/aristath --env CLARA_SMOKE_DEVICE_LABEL=$DEVICE_MODEL_Q --env CLARA_SMOKE_USER='$CLARA_USER_ID' --env CLARA_SMOKE_STARTED_AT='$REMOTE_STARTED_AT' -w /var/home/aristath/clara clara /usr/bin/node apps/clara-app/scripts/queue-release-smoke-command.mjs"
) >"$COMMAND_LOG" 2>&1 &
COMMAND_JOB="$!"
run_acceptance "$PAIRING_PAYLOAD" "CLOUDFLARE" "$VERSION_NAME"
if ! wait "$COMMAND_JOB"; then
	cat "$COMMAND_LOG" >&2
	echo "Signed phone command round-trip failed." >&2
	exit 1
fi
COMMAND_JOB=""
cat "$COMMAND_LOG"

restore_interactive_power
require_inactive_background_delivery

echo "Signed phone acceptance passed on $DEVICE_MODEL ($ANDROID_SERIAL) through Clara"
echo "Clara remains installed and paired; only the temporary test helper was removed."
