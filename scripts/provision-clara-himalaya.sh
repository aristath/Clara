#!/usr/bin/env bash
# Install the pinned full command surface without changing accounts/configuration.
set -euo pipefail
release_version=2.2.1
release_source_sha=261b6d3bce4f0de6399b347525fc3c687f309d83840b4e10a58ab7ad70c03544
install_dir="${CLARA_HIMALAYA_INSTALL_DIR:-$HOME/.local/bin}"
build_dir="$(mktemp -d)"
trap 'rm -rf "$build_dir"' EXIT

if [[ -n "${CLARA_HIMALAYA_PREBUILT:-}" ]]; then
  : "${CLARA_HIMALAYA_PREBUILT_SHA256:?Provide the SHA256 of the prebuilt binary}"
  printf '%s  %s\n' "$CLARA_HIMALAYA_PREBUILT_SHA256" "$CLARA_HIMALAYA_PREBUILT" | sha256sum -c -
  candidate="$CLARA_HIMALAYA_PREBUILT"
else
  curl --fail --location --silent --show-error \
    "https://codeload.github.com/pimalaya/himalaya/tar.gz/refs/tags/v$release_version" \
    --output "$build_dir/source.tgz"
  printf '%s  %s\n' "$release_source_sha" "$build_dir/source.tgz" | sha256sum -c -
  tar -xzf "$build_dir/source.tgz" -C "$build_dir"
  cargo build --release --locked --features m2dir \
    --manifest-path "$build_dir/himalaya-$release_version/Cargo.toml" \
    -j "${CLARA_HIMALAYA_BUILD_JOBS:-2}"
  candidate="$build_dir/himalaya-$release_version/target/release/himalaya"
fi

version_output="$("$candidate" --version)"
[[ "$version_output" == "himalaya v$release_version "* ]]
for backend in imap smtp jmap gmail msgraph maildir m2dir mbox sieve pimdir; do
  [[ "$version_output" == *"+$backend"* ]] || { printf 'Missing backend: %s\n' "$backend" >&2; exit 1; }
done
mkdir -p "$install_dir"
if [[ -f "$install_dir/himalaya" ]]; then
  cp -p "$install_dir/himalaya" "$install_dir/himalaya.backup.$(date +%Y%m%d%H%M%S)"
fi
install -m 755 "$candidate" "$install_dir/.himalaya.next"
mv "$install_dir/.himalaya.next" "$install_dir/himalaya"
"$install_dir/himalaya" --version
