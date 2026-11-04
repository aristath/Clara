"""Provision Krea from Clara's verified bundle without starting GPU work or services."""

import hashlib
import json
from pathlib import Path

from krea2 import atomic_json


def main():
    config = json.loads(Path(__file__).with_name("krea2.json").read_text())
    bundle = Path(config["bundle"]).expanduser()
    root = Path(config["runtime"]).expanduser()
    target = json.loads((bundle / "runtime-support/deployment-target.json").read_text())
    weights = {}
    manifest = json.loads((bundle / "SHA256SUMS.json").read_text())
    for record in manifest["files"]:
        relative = record["path"]
        if Path(relative).parts[0] not in {"diffusion_models", "text_encoders", "vae", "loras"}:
            continue
        source = bundle / relative
        info = source.stat()
        with source.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if info.st_size != record["size"] or digest != record["sha256"]:
            raise RuntimeError(f"Bundle weight verification failed: {relative}")
        weights[relative] = {"size": info.st_size, "mtime_ns": info.st_mtime_ns, "sha256": digest}
    for directory in ("input", "output", "temp", "user", "custom_nodes", "models"):
        (root / directory).mkdir(parents=True, exist_ok=True)
    links = {
        root / "models" / name: bundle / name
        for name in ("diffusion_models", "text_encoders", "vae", "loras")
    }
    for name in config["custom_nodes"]:
        links[root / "custom_nodes" / name] = bundle / "runtime-support/custom_nodes" / name
    for destination, source in links.items():
        if destination.is_symlink() and destination.resolve() == source.resolve():
            continue
        if destination.exists() or destination.is_symlink():
            raise RuntimeError(f"Refusing to replace existing path: {destination}")
        destination.symlink_to(source, target_is_directory=True)
    runtime = {
        "pipeline": "krea2-cuda",
        "backend": "CUDA ComfyUI",
        "device": "NVIDIA RTX 3090 CUDA",
        "gpu_uuid": target["gpu_uuid"],
        "weights": weights,
    }
    atomic_json(root / "runtime.json", runtime)
    config["weights"] = {name: record["sha256"] for name, record in weights.items()}
    atomic_json(Path(__file__).with_name("krea2.json"), config)
    print(f"Verified {len(weights)} Krea weights and provisioned {root}; no services restarted.")


if __name__ == "__main__":
    main()
