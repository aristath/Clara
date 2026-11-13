#!/usr/bin/env bash
# Native builds need Bash/Go, not Node. Only browser asset building uses Node.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
mode=${1:-all}
case "$mode" in
all|native|core|songya|audio|calendar|playbooks|assets|install) ;;
*) echo "Usage: bash scripts/build.sh [all|native|core|songya|audio|calendar|playbooks|assets|install SOURCE]" >&2; exit 2 ;;
esac
if [[ "$mode" == assets && "${2:-}" == --watch ]]; then
	exec node "$root/scripts/ui-assets.mjs" --watch
fi
source=${2:-}
if [[ "$mode" == install ]]; then
	[[ -n "$source" ]] || { echo 'A completed build checkout is required' >&2; exit 2; }
	source=$(cd -- "$source" && pwd)
fi
mkdir -p "$root/.bin"
exec 9>"$root/.bin/.build.lock"
flock 9
stage="$root/.bin/.build"
assets=
# Publication is serialized, so these reserved scratch directories cannot
# belong to another builder. Reuse also clears output left by interruption.
rm -rf -- "$stage" "$root/apps/clara-ui/web/.build-assets"
mkdir -- "$stage"
trap 'rm -rf -- "$stage"; if [[ -n "$assets" ]]; then rm -rf -- "$assets"; fi' EXIT
names=()
while IFS='|' read -r group directory package name; do
	[[ "$mode" == all || "$mode" == native || "$mode" == install || "$mode" == "$group" ]] || continue
	names+=("$name")
	if [[ "$mode" == install ]]; then
		[[ -x "$source/.bin/$name" ]] || { echo "Missing built executable: $name" >&2; exit 1; }
		cp -p -- "$source/.bin/$name" "$stage/$name"
	else
		args=(-C "$root/$directory" build -mod=readonly -trimpath -o "$stage/$name")
		if [[ "$group" == core || "$group" == audio ]]; then args+=(-tags netgo,osusergo); fi
		if [[ "$group" == songya ]]; then
			CGO_ENABLED=0 go "${args[@]}" "$package"
		else
			go "${args[@]}" "$package"
		fi
	fi
done <<'TARGETS'
songya|tools|github.com/aristath/songya/cmd/songya-mcp|songya-mcp
songya|tools|github.com/aristath/songya/cmd/songya-query|songya-query
songya|tools|github.com/aristath/songya/cmd/songya-web|songya-web
audio|packages/audio-transcription|./cmd/audio-transcribe|audio-transcribe
calendar|packages/calendar|./cmd/calendar|calendar
playbooks|packages/playbook-runtime|./cmd/playbook-runtime|playbook-runtime
core|packages/core|./cmd/configure|clara-configure
core|packages/core|./cmd/soul|clara-soul
core|packages/core|./cmd/core|core
TARGETS
if [[ "$mode" == all || "$mode" == assets || "$mode" == install ]]; then
	web="$root/apps/clara-ui/web"
	assets="$web/.build-assets"
	mkdir -- "$assets"
	if [[ "$mode" == install ]]; then
		cp -a -- "$source/apps/clara-ui/web/generated/." "$assets/"
	else
		node "$root/scripts/ui-assets.mjs" --out-dir "$assets"
	fi
	for entry in client editor terminal shell desktop notifications firebase-messaging-sw; do
		[[ -s "$assets/$entry.min.js" ]] || { echo "Missing browser entry: $entry" >&2; exit 1; }
	done
	# Exchange complete directories on the same filesystem. Old assets become
	# disposable build output and are removed by the same cleanup trap.
	if [[ -e "$web/generated" ]]; then
		mv --exchange --no-copy -T -- "$assets" "$web/generated"
	else
		mv -T -- "$assets" "$web/generated"
	fi
fi
# Never replace the .bin directory: a surviving executor still resolves its
# own executable there when launching native helper processes.
for name in "${names[@]}"; do mv -f -- "$stage/$name" "$root/.bin/$name"; done
