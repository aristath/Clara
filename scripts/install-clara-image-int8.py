#!/usr/bin/env python3
"""Promote the already-qualified INT8 runtime without restarting services.

Run on clara.local. Models are linked unchanged, the qualified GGUF/XPU plugin
is copied independently of the benchmark, and container/code/weight identities
are recorded. No downloads, conversions, model selection, or service cutover.
"""

import hashlib
import json
import shutil
import subprocess
from pathlib import Path

BASE = Path.home() / "qwen-image21-b60"
ROOT = BASE / "int8-comfy"
SOURCE = BASE / "omni-comfy-benchmark"
MODEL = "qwen-image-2.1-UC-int8_convrot.safetensors"
IMAGE_ID = "29d8f9e66e0a553947b81a2656f8c8c3c673e75ac61463af62838a65cbf93db2"
PRODUCTION_TAG = "localhost/clara-image-int8:qualified-20261013"
LOADER_SHA = "8bec7829182d320eac5c3d530985607771e9d2f4e4da140133c20804bc01f9d7"


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def install():
    image = subprocess.check_output(
        ["podman", "image", "inspect", IMAGE_ID, "--format", "{{.Id}}"], text=True
    ).strip()
    if image.removeprefix("sha256:") != IMAGE_ID:
        raise RuntimeError("Qualified Intel image is missing")
    # Removing the benchmark tag must not remove production's qualified image.
    subprocess.run(["podman", "tag", IMAGE_ID, PRODUCTION_TAG], check=True)
    plugin = SOURCE / "custom_nodes/ComfyUI-GGUF-Qwen21-XPU"
    if sha256(plugin / "loader.py") != LOADER_SHA:
        raise RuntimeError("Qualified Qwen 2.1 loader changed")
    for name in ("input", "output", "temp", "user", "jobs", "custom_nodes"):
        (ROOT / name).mkdir(parents=True, exist_ok=True)
    shutil.copytree(
        plugin,
        ROOT / "custom_nodes" / plugin.name,
        dirs_exist_ok=True,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".git"),
    )
    models = {
        "diffusion_models": [MODEL],
        "text_encoders": ["qwen3vl_8b_heretic-Q8_0.gguf", "mmproj-qwen3vl_8b_heretic-f16.gguf"],
        "vae": ["qwen_image_2.1_vae_bf16.safetensors"],
    }
    weights = {}
    for category, names in models.items():
        directory = ROOT / "models" / category
        directory.mkdir(parents=True, exist_ok=True)
        for name in names:
            original = BASE / "models" / name
            digest = sha256(original)
            sidecar = original.with_name(name + ".download.json")
            if sidecar.exists():
                saved = json.loads(sidecar.read_text())
                expected = saved.get("sha256")
                if expected and digest != expected:
                    raise RuntimeError(f"Downloaded model checksum mismatch: {name}")
            destination = directory / name
            if destination.is_symlink():
                if destination.resolve() != original.resolve():
                    raise RuntimeError(f"Existing model link differs: {destination}")
            elif destination.exists():
                raise RuntimeError(f"Refusing to overwrite model: {destination}")
            else:
                destination.symlink_to(original)
            info = original.stat()
            weights[name] = {"sha256": digest, "size": info.st_size, "mtime_ns": info.st_mtime_ns}
    shutil.copy2(Path(__file__).with_name("clara-image-run-comfy.sh"), ROOT / "run-comfy.sh")
    shutil.copy2(Path(__file__).with_name("clara-image-run.sh"), ROOT / "run-service.sh")
    (ROOT / "run-service.sh").chmod(0o755)
    (ROOT / "model-paths.yaml").write_text(
        f"clara_int8_models:\n  base_path: {ROOT}/models\n"
        "  diffusion_models: diffusion_models\n  text_encoders: text_encoders\n  vae: vae\n"
        f"clara_int8_custom:\n  base_path: {ROOT}\n  custom_nodes: custom_nodes\n"
    )
    files = [ROOT / "run-comfy.sh", ROOT / "run-service.sh", ROOT / "model-paths.yaml"]
    files += sorted((ROOT / "custom_nodes").rglob("*.py"))
    manifest = {
        "pipeline": "int8-convrot-v1",
        "model": MODEL,
        "backend": "Intel OmniXPU ComfyUI",
        "container_image_id": IMAGE_ID,
        "container_tag": PRODUCTION_TAG,
        "gguf_loader_commit": "373048b8403a7820620065210a691263d4da0a61",
        "gguf_loader_sha256": LOADER_SHA,
        "model_repository": "abenzerps/Qwen-Image-2.1-Uncensored-Quantized",
        "model_revision": "7959e658915f52274897fb573ffeda49de8dc16b",
        "encoder": "qwen3vl_8b_heretic-Q8_0.gguf",
        "vision_projector": "mmproj-qwen3vl_8b_heretic-f16.gguf",
        "vae": "qwen_image_2.1_vae_bf16.safetensors",
        "gpu_pci": "0000:0e:00.0",
        "device": "Intel Arc Pro B60 XPU",
        "defaults": {
            "steps": 25,
            "guidance": 1,
            "sampler": "euler",
            "scheduler": "simple",
            "prefix_cache": {"device": "auto", "dtype": "default"},
            "vae_tile_size": 512,
            "vae_overlap": 64,
            "reference_resolution": 0,
        },
        "models": weights,
        "runtime_files_sha256": {str(path.relative_to(ROOT)): sha256(path) for path in files},
    }
    temporary = ROOT / "runtime.tmp"
    temporary.write_text(json.dumps(manifest, indent=2))
    temporary.replace(ROOT / "runtime.json")
    print(f"Qualified INT8 pipeline installed at {ROOT}; services were not restarted")


if __name__ == "__main__":
    install()
