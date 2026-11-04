"""Durable Krea2 client. A submitted job is recovered, never implicitly replayed."""

import json
import os
import secrets
import signal
import sys
import threading
import time
import urllib.request
from pathlib import Path


def atomic_json(path, value):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w") as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)
    descriptor = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def weight_paths(config, settings):
    if settings.get("workflow"):
        loaders = {
            "UNETLoader": ("diffusion_models", "unet_name"),
            "UnetLoaderGGUF": ("diffusion_models", "unet_name"),
            "CLIPLoader": ("text_encoders", "clip_name"),
            "VAELoader": ("vae", "vae_name"),
            "LoraLoaderModelOnly": ("loras", "lora_name"),
        }
        return [
            (category, node["inputs"][field])
            for node in settings["workflow"].values()
            if node["class_type"] in loaders
            for category, field in [loaders[node["class_type"]]]
        ]
    weights = [
        ("diffusion_models", settings["model"]),
        ("text_encoders", config["encoder"]),
        ("vae", config["vae"]),
    ]
    weights += [("loras", adapter["filename"]) for adapter in settings.get("adapters", [])]
    if settings.get("style"):
        weights.append(("loras", settings["style"]["filename"]))
    if settings.get("input_path"):
        weights.append(("loras", config["reid"]))
    return weights


def verify_weights(config, settings):
    root = Path(config["runtime"]).expanduser()
    manifest = json.loads((root / "runtime.json").read_text())
    selected = {}
    for category, name in weight_paths(config, settings):
        if Path(name).name != name:
            raise ValueError("Invalid weight filename")
        relative = category + "/" + name
        info = (root / "models" / relative).stat()
        expected = manifest["weights"][relative]
        frozen = settings.get("weights", config["weights"])
        if relative not in frozen:
            raise RuntimeError("Saved weight identity is missing: " + relative)
        original = frozen[relative]
        original_hash = original.get("sha256") if isinstance(original, dict) else original
        if original_hash != expected.get("sha256"):
            raise RuntimeError("Weight identity differs from the saved generation: " + relative)
        selected[relative] = expected
        if info.st_size != expected["size"] or info.st_mtime_ns != expected["mtime_ns"]:
            raise RuntimeError("Weight changed since provisioning: " + relative)

    return selected


def main():
    folder = Path.cwd()
    source = Path(__file__).parent
    config = json.loads((source / "krea2.json").read_text())
    if os.environ.get("OPERATION") == "describe":
        ready = {}
        for key, model in json.loads(os.environ["IMAGE_MODELS"]).items():
            try:
                verify_weights(config, {"model": model["filename"]})
                ready[key] = True
            except (OSError, KeyError, ValueError, RuntimeError):
                ready[key] = False
        print(json.dumps(ready))
        return
    sys.path.insert(0, str(Path(os.environ["CLARA_APP_ROOT"]) / "scripts"))
    from clara_gpu_router import ROUTER, run_media

    cancelled = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: cancelled.set())
    receipt = folder / "result.json"
    submitted = folder / "submitted.json"
    recovered = receipt.exists()
    if not recovered:
        if submitted.exists():
            json.loads(submitted.read_text())  # Damaged state must not become an unsubmitted job.
            failure = folder / "failure.json"
            detail = (
                json.loads(failure.read_text())["error"]
                if failure.exists()
                else "Inspect the router and retained workflow before retrying."
            )
            raise RuntimeError(
                "Krea2 submission has no completion receipt; it was not replayed. " + detail
            )
        request = json.loads(Path(os.environ["IMAGE_REQUEST_FILE"]).read_text())
        if request["seed"] == -1:
            request["seed"] = secrets.randbelow(9007199254740992)
        request["weights"] = verify_weights(config, request)
        atomic_json(folder / "settings.json", request)
        job_id = secrets.token_hex(16)
        atomic_json(submitted, {"job_id": job_id})
        try:
            run_media(
                "image",
                {
                    "script": str(source / "krea2-worker.py"),
                    "input": {
                        "id": job_id,
                        "folder": str(folder),
                        "settings": request,
                        "config": config,
                    },
                },
                cancelled,
            )
        except Exception:
            if not receipt.exists():
                raise
            recovered = True

    # Recovered output is usable only after the router confirms restoration.
    while recovered:
        if cancelled.is_set():
            raise InterruptedError("Image generation cancelled")
        with urllib.request.urlopen(ROUTER + "/api/gpu", timeout=15) as response:
            state = json.load(response)
        if state.get("error"):
            raise RuntimeError("GPU restoration needs recovery: " + str(state["error"]))
        if state.get("phase") == "llm":
            break
        time.sleep(0.5)
    print(receipt.read_text(), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(
            json.dumps(
                {"error": str(error), "outcomeUnknown": (Path.cwd() / "submitted.json").exists()}
            ),
            flush=True,
        )
        sys.exit(1)
