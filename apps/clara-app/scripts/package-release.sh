#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
ANDROID_SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
EXPECTED_CERT_SHA256="7f3480ca5274e72d5dd055e5732d37488434e11d008c560a9ff375ff64d6e954"

if [[ -z "$ANDROID_SDK_ROOT" ]]; then
	echo "Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
	exit 2
fi
BUILD_TOOLS_VERSION="$(find "$ANDROID_SDK_ROOT/build-tools" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -V | tail -1)"
APKSIGNER="$ANDROID_SDK_ROOT/build-tools/$BUILD_TOOLS_VERSION/apksigner"
APKANALYZER="$ANDROID_SDK_ROOT/cmdline-tools/latest/bin/apkanalyzer"
if [[ ! -x "$APKSIGNER" ]]; then
	echo "Android apksigner is missing: $APKSIGNER" >&2
	exit 2
fi
if [[ ! -x "$APKANALYZER" ]]; then
	echo "Android APK Analyzer is missing: $APKANALYZER" >&2
	exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
	echo "jq is required to read Android's release metadata." >&2
	exit 2
fi

cd "$APP_DIR"
./gradlew --no-daemon :ui:assembleRelease

METADATA="$APP_DIR/ui/build/outputs/apk/release/output-metadata.json"
VERSION_NAME="$(jq -er '.elements[0].versionName' "$METADATA")"
VERSION_CODE="$(jq -er '.elements[0].versionCode' "$METADATA")"
OUTPUT_FILE="$(jq -er '.elements[0].outputFile' "$METADATA")"
SOURCE_APK="$APP_DIR/ui/build/outputs/apk/release/$OUTPUT_FILE"
DIST_DIR="$APP_DIR/dist"
DIST_APK="$DIST_DIR/Clara-$VERSION_NAME.apk"
mkdir -p "$DIST_DIR"
install -m 0644 "$SOURCE_APK" "$DIST_APK"

analyze_manifest() {
	ANDROID_HOME="$ANDROID_SDK_ROOT" "$APKANALYZER" manifest "$1" "$DIST_APK"
}
assert_manifest_value() {
	local field="$1"
	local expected="$2"
	local actual
	actual="$(analyze_manifest "$field")"
	if [[ "$actual" != "$expected" ]]; then
		echo "Release manifest $field mismatch: expected $expected, got $actual" >&2
		exit 1
	fi
}
assert_manifest_value application-id clara.app
assert_manifest_value min-sdk 36
assert_manifest_value target-sdk 36
assert_manifest_value debuggable false
assert_manifest_value version-name "$VERSION_NAME"
assert_manifest_value version-code "$VERSION_CODE"

VERIFY_OUTPUT="$($APKSIGNER verify --verbose --print-certs "$DIST_APK" 2>&1)"
if [[ "$VERIFY_OUTPUT" != *"Verifies"* ]]; then
	printf '%s\n' "$VERIFY_OUTPUT" >&2
	exit 1
fi
ACTUAL_CERT_SHA256="$(printf '%s\n' "$VERIFY_OUTPUT" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p' | head -1)"
if [[ "$ACTUAL_CERT_SHA256" != "$EXPECTED_CERT_SHA256" ]]; then
	echo "Release certificate mismatch: $ACTUAL_CERT_SHA256" >&2
	exit 1
fi

(
	cd "$DIST_DIR"
	sha256sum "$(basename "$DIST_APK")" >"$(basename "$DIST_APK").sha256"
)
echo "Packaged $DIST_APK"
echo "Certificate SHA-256: $ACTUAL_CERT_SHA256"
cat "$DIST_APK.sha256"
