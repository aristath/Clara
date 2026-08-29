#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
ADB="${ANDROID_HOME:?ANDROID_HOME is required}/platform-tools/adb"
DEVICE="${CLARA_ANDROID_DEVICE:-emulator-5554}"
APP_COMPONENT="clara.app/.system.accessibility.ClaraAccessibilityService"
APP_RECEIVER="clara.app/clara.app.ui.accessibility.AccessibilityDebugReceiver"
SMOKE_RECEIVER="clara.release.smoke/.TestNotificationReceiver"
APP_APK="$APP_DIR/ui/build/outputs/apk/debug/ui-debug.apk"
SMOKE_APK="$APP_DIR/release-smoke/build/outputs/apk/debug/release-smoke-debug.apk"

adb() {
	"$ADB" -s "$DEVICE" "$@"
}

if [[ "$(adb shell getprop ro.kernel.qemu | tr -d '\r')" != "1" ]]; then
	echo "The accessibility-service acceptance resets Clara and must run on a disposable emulator." >&2
	exit 2
fi

previous_services="$(adb shell settings get secure enabled_accessibility_services | tr -d '\r')"
previous_enabled="$(adb shell settings get secure accessibility_enabled | tr -d '\r')"
if [[ "$previous_services" != "null" && -n "$previous_services" && ! "$previous_services" =~ ^[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+(:[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+)*$ ]]; then
	previous_services="null"
fi
if [[ "$previous_enabled" != "0" && "$previous_enabled" != "1" ]]; then
	previous_enabled="0"
fi
notification_was_granted=false

restore() {
	adb shell am broadcast -n "$APP_RECEIVER" --es op cleanup >/dev/null 2>&1 || true
	adb shell am broadcast -n "$SMOKE_RECEIVER" --es op accessibility_reset >/dev/null 2>&1 || true
	if [[ "$notification_was_granted" == "false" ]]; then
		adb shell pm revoke clara.app android.permission.POST_NOTIFICATIONS >/dev/null 2>&1 || true
	fi
	if [[ -z "$previous_services" || "$previous_services" == "null" ]]; then
		adb shell settings delete secure enabled_accessibility_services >/dev/null
	else
		adb shell settings put secure enabled_accessibility_services "$previous_services"
	fi
	adb shell settings put secure accessibility_enabled "${previous_enabled:-0}"
}
trap restore EXIT

"$APP_DIR/gradlew" -p "$APP_DIR" :ui:assembleDebug :release-smoke:assembleDebug >/dev/null
adb uninstall clara.app >/dev/null 2>&1 || true
adb uninstall clara.release.smoke >/dev/null 2>&1 || true
adb install -r -t "$APP_APK" >/dev/null
adb install -r -t "$SMOKE_APK" >/dev/null
if adb shell dumpsys package clara.app | grep -Fq 'android.permission.POST_NOTIFICATIONS: granted=true'; then
	notification_was_granted=true
else
	adb shell pm grant clara.app android.permission.POST_NOTIFICATIONS
fi

adb shell am broadcast -n "$SMOKE_RECEIVER" --es op accessibility_reset >/dev/null
adb shell settings put secure enabled_accessibility_services "$APP_COMPONENT"
adb shell settings put secure accessibility_enabled 1

deadline=$((SECONDS + 15))
while (( SECONDS < deadline )); do
	if adb shell dumpsys accessibility | grep -Fq "clara.app.system.accessibility.ClaraAccessibilityService"; then
		break
	fi
	sleep 0.25
done
adb shell dumpsys accessibility | grep -Fq "clara.app.system.accessibility.ClaraAccessibilityService"

adb shell am broadcast -n "$APP_RECEIVER" --es op seed | grep -Fq "seeded=true"
adb shell am broadcast -n "$APP_RECEIVER" --es op mutate | grep -Fq "mutated=true"
changed="$(adb shell am broadcast -n "$APP_RECEIVER" --es op start | tr -d '\r')"
grep -Fq "changed after review" <<<"$changed"
changed_status="$(adb shell am broadcast -n "$APP_RECEIVER" --es op status | tr -d '\r')"
grep -Fq "status=missing" <<<"$changed_status"
adb shell am broadcast -n "$APP_RECEIVER" --es op cleanup >/dev/null

seed="$(adb shell am broadcast -n "$APP_RECEIVER" --es op seed | tr -d '\r')"
grep -Fq "seeded=true" <<<"$seed"
adb shell am start -W -n clara.release.smoke/.AccessibilityFixtureActivity >/dev/null

deadline=$((SECONDS + 10))
while (( SECONDS < deadline )); do
	if adb shell dumpsys window windows | grep -Fq "clara.release.smoke"; then
		break
	fi
	sleep 0.25
done

started="$(adb shell am broadcast -n "$APP_RECEIVER" --es op start | tr -d '\r')"
grep -Fq "started=true" <<<"$started"

deadline=$((SECONDS + 5))
visible=false
while (( SECONDS < deadline )); do
	if adb shell dumpsys notification --noredact | grep -Fq "Clara device control is active"; then
		visible=true
		break
	fi
	sleep 0.1
done
[[ "$visible" == "true" ]]

deadline=$((SECONDS + 15))
status=""
while (( SECONDS < deadline )); do
	status="$(adb shell am broadcast -n "$APP_RECEIVER" --es op status | tr -d '\r')"
	if grep -Fq "status=completed,step=2" <<<"$status"; then
		break
	fi
	sleep 0.25
done
grep -Fq "status=completed,step=2" <<<"$status"
grep -Fq "connected=true" <<<"$status"

fixture="$(adb shell am broadcast -n "$SMOKE_RECEIVER" --es op accessibility_status | tr -d '\r')"
grep -Fq "clicked=true" <<<"$fixture"

adb shell am broadcast -n "$APP_RECEIVER" --es op cleanup >/dev/null
adb shell am broadcast -n "$SMOKE_RECEIVER" --es op accessibility_reset >/dev/null
adb shell am broadcast -n "$APP_RECEIVER" --es op seed >/dev/null
adb shell am start -W -a android.settings.SETTINGS >/dev/null
adb shell am broadcast -n "$APP_RECEIVER" --es op start | grep -Fq "started=true"

deadline=$((SECONDS + 10))
status=""
while (( SECONDS < deadline )); do
	status="$(adb shell am broadcast -n "$APP_RECEIVER" --es op status | tr -d '\r')"
	if grep -Fq "status=failed,step=0" <<<"$status"; then
		break
	fi
	sleep 0.1
done
grep -Fq "status=failed,step=0" <<<"$status"
fixture="$(adb shell am broadcast -n "$SMOKE_RECEIVER" --es op accessibility_status | tr -d '\r')"
grep -Fq "clicked=false" <<<"$fixture"

adb shell am broadcast -n "$APP_RECEIVER" --es op cleanup >/dev/null
adb shell am broadcast -n "$SMOKE_RECEIVER" --es op accessibility_reset >/dev/null
adb shell am broadcast -n "$APP_RECEIVER" --es op seed >/dev/null
adb shell am force-stop clara.release.smoke
adb shell am start -W -n clara.release.smoke/.AccessibilityFixtureActivity >/dev/null
deadline=$((SECONDS + 10))
while (( SECONDS < deadline )); do
	if adb shell dumpsys activity activities | grep -F "topResumedActivity=" | grep -Fq "clara.release.smoke"; then
		break
	fi
	sleep 0.1
done
adb shell dumpsys activity activities | grep -F "topResumedActivity=" | grep -Fq "clara.release.smoke"
adb shell am broadcast -n "$APP_RECEIVER" --es op start | grep -Fq "started=true"

deadline=$((SECONDS + 5))
status=""
while (( SECONDS < deadline )); do
	status="$(adb shell am broadcast -n "$APP_RECEIVER" --es op status | tr -d '\r')"
	if grep -Fq "status=running,step=1" <<<"$status"; then
		break
	fi
	sleep 0.05
done
grep -Fq "status=running,step=1" <<<"$status"
adb shell am broadcast -n "$APP_RECEIVER" --es op stop | grep -Fq "stopping=true"

deadline=$((SECONDS + 5))
while (( SECONDS < deadline )); do
	status="$(adb shell am broadcast -n "$APP_RECEIVER" --es op status | tr -d '\r')"
	if grep -Fq "status=stopped,step=1" <<<"$status"; then
		break
	fi
	sleep 0.05
done
grep -Fq "status=stopped,step=1" <<<"$status"

adb shell am broadcast -n "$APP_RECEIVER" --es op cleanup >/dev/null
adb shell am broadcast -n "$SMOKE_RECEIVER" --es op accessibility_reset >/dev/null
adb shell am broadcast -n "$APP_RECEIVER" --es op seed >/dev/null
adb shell am force-stop clara.release.smoke
adb shell am start -W -n clara.release.smoke/.AccessibilityFixtureActivity >/dev/null
deadline=$((SECONDS + 10))
while (( SECONDS < deadline )); do
	if adb shell dumpsys activity activities | grep -F "topResumedActivity=" | grep -Fq "clara.release.smoke"; then
		break
	fi
	sleep 0.1
done
adb shell am broadcast -n "$APP_RECEIVER" --es op start | grep -Fq "started=true"
deadline=$((SECONDS + 5))
while (( SECONDS < deadline )); do
	status="$(adb shell am broadcast -n "$APP_RECEIVER" --es op status | tr -d '\r')"
	if grep -Fq "status=running,step=1" <<<"$status"; then
		break
	fi
	sleep 0.05
done
grep -Fq "status=running,step=1" <<<"$status"
adb shell am broadcast -n "$APP_RECEIVER" --es op revoke | grep -Fq "revoked=true"
deadline=$((SECONDS + 10))
while (( SECONDS < deadline )); do
	status="$(adb shell am broadcast -n "$APP_RECEIVER" --es op status | tr -d '\r')"
	if grep -Fq "status=failed,step=1" <<<"$status"; then
		break
	fi
	sleep 0.1
done
grep -Fq "status=failed,step=1" <<<"$status"
grep -Fq "app permissions changed" <<<"$status"

printf 'Accessibility service acceptance passed: immutable review, exact external control, visible active state, safe screen mismatch, user stop, live authority revocation, durable completion, and audit.\n'
