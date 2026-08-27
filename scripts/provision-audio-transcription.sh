#!/usr/bin/env bash
set -euo pipefail

# Reproducible CPU-only speech runtime for Clara's private Android voice-note
# transcription. Run this as the Clara service owner in the same environment as
# Core. Clara's standard box installation uses its toolbox container.

readonly whisper_tag="v1.8.1"
readonly whisper_commit="a91dd3be72f70dd1b3cb6e252f35fa17b93f596c"
readonly model_sha256="1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"
readonly model_url="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin"

whisper_root="${CLARA_WHISPER_SOURCE_DIR:-${HOME:?}/whisper.cpp}"
model_path="${CLARA_WHISPER_MODEL:-${HOME:?}/.local/share/clara/models/whisper/ggml-small.bin}"
build_dir="${whisper_root}/build"

for command in git cmake curl sha256sum getconf; do
	command -v "$command" >/dev/null 2>&1 || {
		echo "Missing required command: $command" >&2
		exit 1
	}
done

if [[ ! -e "$whisper_root" ]]; then
	git clone --branch "$whisper_tag" --depth 1 https://github.com/ggerganov/whisper.cpp.git "$whisper_root"
elif [[ ! -d "$whisper_root/.git" ]]; then
	echo "Refusing to replace non-git path: $whisper_root" >&2
	exit 1
fi

actual_commit="$(git -C "$whisper_root" rev-parse HEAD)"
if [[ "$actual_commit" != "$whisper_commit" ]]; then
	echo "Unexpected whisper.cpp commit at $whisper_root" >&2
	echo "Expected: $whisper_commit" >&2
	echo "Actual:   $actual_commit" >&2
	exit 1
fi

cmake \
	-S "$whisper_root" \
	-B "$build_dir" \
	-DCMAKE_BUILD_TYPE=Release \
	-DBUILD_SHARED_LIBS=ON \
	-DWHISPER_BUILD_EXAMPLES=ON \
	-DWHISPER_BUILD_TESTS=OFF \
	-DWHISPER_SDL2=OFF \
	-DGGML_CUDA=OFF \
	-DGGML_HIP=OFF \
	-DGGML_VULKAN=OFF
cmake --build "$build_dir" --target whisper-cli --parallel "$(getconf _NPROCESSORS_ONLN)"

mkdir -p "$(dirname "$model_path")"
if [[ -f "$model_path" ]] && [[ "$(sha256sum "$model_path" | cut -d ' ' -f 1)" == "$model_sha256" ]]; then
	:
else
	temporary_model="$(mktemp "${model_path}.download.XXXXXX")"
	trap 'rm -f "${temporary_model:-}"' EXIT
	curl --fail --location --proto '=https' --tlsv1.2 --output "$temporary_model" "$model_url"
	echo "$model_sha256  $temporary_model" | sha256sum --check --status
	chmod 0600 "$temporary_model"
	mv "$temporary_model" "$model_path"
	trap - EXIT
fi

"$build_dir/bin/whisper-cli" --help >/dev/null 2>&1
echo "Clara audio transcription is provisioned."
echo "CLI:   $build_dir/bin/whisper-cli"
echo "Model: $model_path"
