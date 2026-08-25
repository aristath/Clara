#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${ANDROID_SERIAL:-}" ]]; then
	echo "Set ANDROID_SERIAL to an explicit emulator or disposable test device." >&2
	exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
ANDROID_SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [[ -z "$ANDROID_SDK_ROOT" ]]; then
	echo "Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
	exit 2
fi

ADB="$ANDROID_SDK_ROOT/platform-tools/adb"
APK_ANALYZER="$ANDROID_SDK_ROOT/cmdline-tools/latest/bin/apkanalyzer"
CURRENT_APK="$APP_DIR/ui/build/outputs/apk/debug/ui-debug.apk"
TEST_APK="$APP_DIR/ui/build/outputs/apk/androidTest/debug/ui-debug-androidTest.apk"
RUNNER="clara.app.test/androidx.test.runner.AndroidJUnitRunner"
TEST_CLASS="clara.app.ui.UpgradeInstallInstrumentedTest"

for tool in "$ADB" "$APK_ANALYZER"; do
	if [[ ! -x "$tool" ]]; then
		echo "Required Android tool is missing: $tool" >&2
		exit 2
	fi
done
if ! "$ADB" -s "$ANDROID_SERIAL" get-state >/dev/null 2>&1; then
	echo "Android device is not ready: $ANDROID_SERIAL" >&2
	exit 2
fi
if [[ "$("$ADB" -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r')" != "1" ]]; then
	echo "The upgrade gate removes Clara and must run on a disposable emulator." >&2
	exit 2
fi

cd "$APP_DIR"
./gradlew --no-daemon :ui:assembleDebug :ui:assembleDebugAndroidTest
CURRENT_VERSION_CODE="$($APK_ANALYZER manifest version-code "$CURRENT_APK")"
if [[ ! "$CURRENT_VERSION_CODE" =~ ^[0-9]+$ ]] || (( CURRENT_VERSION_CODE <= 1 )); then
	echo "Could not determine a usable current versionCode: $CURRENT_VERSION_CODE" >&2
	exit 2
fi
BASELINE_VERSION_CODE=$((CURRENT_VERSION_CODE - 1))

cleanup() {
	"$ADB" -s "$ANDROID_SERIAL" shell am force-stop clara.app >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.test >/dev/null 2>&1 || true
	"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
}
trap cleanup EXIT

run_upgrade_phase() {
	local phase="$1"
	local output
	output="$(
		"$ADB" -s "$ANDROID_SERIAL" shell am instrument -w \
			-e class "$TEST_CLASS" \
			-e upgradePhase "$phase" \
			"$RUNNER" 2>&1
	)"
	printf '%s\n' "$output"
	if [[ "$output" != *"OK (1 test)"* ]]; then
		echo "Upgrade instrumentation phase failed: $phase" >&2
		return 1
	fi
}

./gradlew --no-daemon :ui:assembleDebug :ui:assembleDebugAndroidTest -PclaraVersionCode="$BASELINE_VERSION_CODE"
BASELINE_BUILT_VERSION="$($APK_ANALYZER manifest version-code "$CURRENT_APK")"
if [[ "$BASELINE_BUILT_VERSION" != "$BASELINE_VERSION_CODE" ]]; then
	echo "Baseline APK version mismatch: expected $BASELINE_VERSION_CODE, built $BASELINE_BUILT_VERSION" >&2
	exit 1
fi
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app.test >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" uninstall clara.app >/dev/null 2>&1 || true
"$ADB" -s "$ANDROID_SERIAL" install -r -d -t "$CURRENT_APK"
"$ADB" -s "$ANDROID_SERIAL" shell pm clear clara.app >/dev/null
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$TEST_APK"
run_upgrade_phase seed
"$ADB" -s "$ANDROID_SERIAL" shell am force-stop clara.app

./gradlew --no-daemon :ui:assembleDebug
CURRENT_BUILT_VERSION="$($APK_ANALYZER manifest version-code "$CURRENT_APK")"
if [[ "$CURRENT_BUILT_VERSION" != "$CURRENT_VERSION_CODE" ]]; then
	echo "Current APK version mismatch: expected $CURRENT_VERSION_CODE, built $CURRENT_BUILT_VERSION" >&2
	exit 1
fi
"$ADB" -s "$ANDROID_SERIAL" install -r -t "$CURRENT_APK"
run_upgrade_phase verify

echo "Upgrade preservation passed: $BASELINE_VERSION_CODE -> $CURRENT_VERSION_CODE on $ANDROID_SERIAL"
