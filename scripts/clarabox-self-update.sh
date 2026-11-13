#!/usr/bin/env bash
# Clarabox self-update: application repos + rebuilds.
#
# Runs at boot before the Clara service stack. Each component is best-effort:
# failures are logged and the stack is still released so the box can come up
# degraded instead of being trapped at boot.
set -u

LOG="$HOME/self-update.log"
exec >>"$LOG" 2>&1
echo "============================================================"
echo "=== [$(date -Is)] Phase B: app updates ==="

cexec() {
	podman exec --user aristath --env HOME=/var/home/aristath \
		-w /var/home/aristath clara bash -lc "$1"
}

cexec_root() {
	podman exec --user root --env HOME=/root \
		-w /root clara bash -lc "$1"
}

podman start clara >/dev/null 2>&1 || true

refresh_toolbox_trust() {
	# Toolbx replaces the container trust module with a client for this socket.
	# A raw `podman start` does not create the server, so package scriptlets that
	# run update-ca-trust would otherwise replace the CA bundles with empty files.
	toolbox run --container clara true >/dev/null 2>&1 &&
		cexec_root 'update-ca-trust && test -s /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem'
}

echo "--- [$(date +%T)] toolbox trust initialization ---"
if refresh_toolbox_trust; then
	echo "[toolbox] CA trust ready"
	toolbox_trust_ready=1
else
	echo "[toolbox] CA trust initialization FAILED; skipping dnf upgrade"
	toolbox_trust_ready=0
fi

echo "--- [$(date +%T)] toolbox dnf upgrade ---"
if [ "$toolbox_trust_ready" -eq 1 ] && cexec_root 'dnf -y upgrade --refresh && dnf -y install poppler-utils libavcodec-freeworld' && refresh_toolbox_trust; then
	echo "[toolbox] dnf upgrade, runtime dependencies, and CA trust refresh OK"
else
	echo "[toolbox] dnf upgrade skipped or FAILED"
fi

repo_status() {
	local dir="$1" br="$2" before after
	if ! cexec "cd ~/$dir && git fetch --quiet origin $br" 1>&2; then
		echo "[$dir] git fetch FAILED" 1>&2
		echo "error"
		return
	fi
	before=$(cexec "git -C ~/$dir rev-parse HEAD" 2>/dev/null)
	after=$(cexec "git -C ~/$dir rev-parse origin/$br" 2>/dev/null)
	if [ -z "$after" ]; then
		echo "[$dir] cannot resolve origin/$br" 1>&2
		echo "error"
		return
	fi
	if [ "$before" = "$after" ]; then
		echo "[$dir] up to date (${before:0:9})" 1>&2
		echo "same"
		return
	fi
	if cexec "cd ~/$dir && git reset --hard origin/$br" 1>&2; then
		echo "[$dir] ${before:0:9} -> ${after:0:9}" 1>&2
		echo "changed"
	else
		echo "[$dir] git reset FAILED" 1>&2
		echo "error"
	fi
}

build() {
	local name="$1" cmd="$2"
	echo "--- [$(date +%T)] rebuild $name ---"
	if cexec "$cmd"; then
		echo "[$name] build OK"
	else
		echo "[$name] build FAILED"
	fi
}

component() {
	local dir="$1" br="$2" name="$3" cmd="$4" st
	st=$(repo_status "$dir" "$br")
	echo "[$name] fetch: $st"
	if [ "$st" = "changed" ]; then
		build "$name" "$cmd"
	fi
}

# Build committed Clara source before advancing the live checkout. Always retry
# at boot, including when a previous build/install failed at the same revision.
# Other components retain their existing update policy below.
echo "--- [$(date +%T)] rebuild Clara ---"
if cexec '
set -euo pipefail
export PATH="$HOME/.local/lib/clara-node-v24.22.2/bin:$PATH"
cd ~/clara
test "$(git branch --show-current)" = main
git diff --quiet
git diff --cached --quiet
git fetch --quiet origin main
revision=$(git rev-parse origin/main)
git merge-base --is-ancestor HEAD "$revision"
live=$PWD
mkdir -p "$HOME/.cache"
checkout=$(mktemp -d "$HOME/.cache/clara-update-XXXXXX")
git worktree add --detach "$checkout" "$revision"
trap '\''git -C "$live" worktree remove "$checkout"'\'' EXIT
cd "$checkout"
npm ci --include=dev
bash scripts/build.sh all
cargo build --release --manifest-path apps/url-summarizer/Cargo.toml --target-dir "$live/apps/url-summarizer/target"
git diff HEAD --quiet
cd "$live"
git diff --quiet
git diff --cached --quiet
test "$(git branch --show-current)" = main
git merge --ff-only "$revision"
bash scripts/build.sh install "$checkout"
install -m 0755 apps/url-summarizer/target/release/clara-url-summarizer "$HOME/.clara-url-summarizer/bin/.clara-url-summarizer-install"
mv -f "$HOME/.clara-url-summarizer/bin/.clara-url-summarizer-install" "$HOME/.clara-url-summarizer/bin/clara-url-summarizer"
'; then
	echo '[Clara] build/install OK'
else
	echo '[Clara] update/build/install FAILED; boot will retry without resetting local work'
fi

component llama.cpp master "llama.cpp" \
	'cd ~/llama.cpp && cmake --build build -j --config Release'

component llama.cpp-cuda master "llama.cpp-cuda" \
	'cd ~/llama.cpp-cuda && cmake --build build -j "$(nproc)" --target llama-server llama-fit-params --config Release'

component inference-router main "inference-router" \
	'cd ~/inference-router && cargo build --release'

component stable-diffusion.cpp master "stable-diffusion.cpp" \
	'cd ~/stable-diffusion.cpp && git submodule update --init --recursive && cmake --build build -j --config Release'

echo "=== [$(date -Is)] Phase B complete -> releasing Clara stack ==="
exit 0
