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
ZIPALIGN="$ANDROID_SDK_ROOT/build-tools/$BUILD_TOOLS_VERSION/zipalign"
APKANALYZER="$ANDROID_SDK_ROOT/cmdline-tools/latest/bin/apkanalyzer"
if [[ ! -x "$APKSIGNER" ]]; then
	echo "Android apksigner is missing: $APKSIGNER" >&2
	exit 2
fi
if [[ ! -x "$APKANALYZER" ]]; then
	echo "Android APK Analyzer is missing: $APKANALYZER" >&2
	exit 2
fi
if [[ ! -x "$ZIPALIGN" ]]; then
	echo "Android zipalign is missing: $ZIPALIGN" >&2
	exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
	echo "jq is required to read Android's release metadata." >&2
	exit 2
fi
if ! command -v unzip >/dev/null 2>&1; then
	echo "unzip is required to inspect Android native libraries." >&2
	exit 2
fi
if ! command -v readelf >/dev/null 2>&1; then
	echo "readelf is required to inspect Android native-library load alignment." >&2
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
RELEASE_MANIFEST="$(ANDROID_HOME="$ANDROID_SDK_ROOT" "$APKANALYZER" manifest print "$DIST_APK")"
if [[ "$RELEASE_MANIFEST" != *'android:allowBackup="false"'* ]]; then
	echo "Release manifest must disable Android backups." >&2
	exit 1
fi
if [[ "$RELEASE_MANIFEST" != *'android:usesCleartextTraffic="false"'* ]]; then
	echo "Release manifest must explicitly reject cleartext traffic." >&2
	exit 1
fi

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

# Android 15+ devices may use 16 KB memory pages. ZIP alignment alone is not
# sufficient: every arm64 ELF load segment must also be built for 16 KB pages.
"$ZIPALIGN" -c -P 16 4 "$DIST_APK"
mapfile -t ARM64_LIBRARIES < <(unzip -Z1 "$DIST_APK" 'lib/arm64-v8a/*.so' 2>/dev/null || true)
if ((${#ARM64_LIBRARIES[@]} == 0)); then
	echo "Release APK has no arm64-v8a native libraries." >&2
	exit 1
fi
ALIGNMENT_TEMP="$(mktemp -d /tmp/clara-release-alignment.XXXXXX)"
cleanup_alignment() {
	if [[ -n "${ALIGNMENT_TEMP:-}" && -d "$ALIGNMENT_TEMP" ]]; then
		find "$ALIGNMENT_TEMP" -depth -delete
	fi
}
trap cleanup_alignment EXIT
for library in "${ARM64_LIBRARIES[@]}"; do
	extracted="$ALIGNMENT_TEMP/library.so"
	unzip -p "$DIST_APK" "$library" >"$extracted"
	mapfile -t load_alignments < <(readelf -lW "$extracted" | awk '$1 == "LOAD" {print $NF}')
	if ((${#load_alignments[@]} == 0)); then
		echo "Could not inspect ELF load segments in $library." >&2
		exit 1
	fi
	for alignment in "${load_alignments[@]}"; do
		if [[ ! "$alignment" =~ ^0x[0-9a-fA-F]+$ ]] || ((alignment < 0x4000)); then
			echo "$library has an incompatible PT_LOAD alignment: $alignment" >&2
			exit 1
		fi
	done
done
cleanup_alignment
trap - EXIT

(
	cd "$DIST_DIR"
	sha256sum "$(basename "$DIST_APK")" >"$(basename "$DIST_APK").sha256"
)
echo "Packaged $DIST_APK"
echo "Certificate SHA-256: $ACTUAL_CERT_SHA256"
echo "16 KB ZIP and arm64 ELF alignment verified (${#ARM64_LIBRARIES[@]} libraries)"
cat "$DIST_APK.sha256"
