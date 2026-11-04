"""One-time upgrade of the previous image playbook and retained Krea2 media.

Default is read-only. --apply atomically replaces only the planned files.
No weights, image bytes, backend jobs, or unrelated playbooks are removed.
"""

import argparse
import copy
import hashlib
import json
import os
from pathlib import Path


def atomic_write(path, text):
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w") as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)
    descriptor = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def atomic_json(path, value):
    atomic_write(path, json.dumps(value, indent=2) + "\n")


def plan(playbook, data, stores, bundled):
    recipe = json.loads((playbook / "recipe.json").read_text())
    template = json.loads((bundled / "recipe.json").read_text())
    config = json.loads(
        (
            playbook / "krea2.json"
            if (playbook / "krea2.json").exists()
            else bundled / "krea2.json"
        ).read_text()
    )
    writes = {}
    if "pipelines" not in recipe:
        recipe["pipelines"] = template["pipelines"]
        mapping = {
            "default_style": "style",
            "style_strength": "style_strength",
            "explicit": "explicit",
            "default_adapters": "adapters",
            "reid_strength": "reid_strength",
        }
        for source, target in mapping.items():
            if source in recipe:
                config["defaults"][target] = recipe.pop(source)
        for key, model in recipe["models"].items():
            model["pipeline"] = "krea2"
            model.setdefault("name", template["models"].get(key, {}).get("name", key))
        tools = json.loads((playbook / "tools.json").read_text())
        base_tools = json.loads((bundled / "tools.json").read_text())
        for name, tool in tools.items():
            operation = "edit" if name == "edit_image" else "generate"
            old = tool["function"]["parameters"]["properties"]
            for key in config["properties"][operation]:
                if key in old:
                    config["properties"][operation][key] = old[key]
                    config["properties"][operation][key].pop("enum", None)
                    if "items" in config["properties"][operation][key]:
                        config["properties"][operation][key]["items"].pop("enum", None)
            tool["function"]["parameters"] = base_tools[name]["function"]["parameters"]
            tool["function"]["description"] = (
                tool["function"]["description"]
                .replace(
                    "Krea uses ReID for the source and can stack a style LoRA.",
                    "The selected pipeline supplies its editing behavior.",
                )
                .replace(
                    " Generative editing is not pixel-exact; no mask or img2img strength control.",
                    "",
                )
            )
        meta = json.loads((playbook / "playbook.json").read_text())
        meta["verbatimInputs"] = list(
            dict.fromkeys([*meta.get("verbatimInputs", []), "image_generation"])
        )
        writes[playbook / "tools.json"] = tools
        writes[playbook / "playbook.json"] = meta
        writes[playbook / "recipe.json"] = recipe
        writes[playbook / "krea2.json"] = config
        for file in bundled.iterdir():
            if file.suffix in {".py", ".mjs"} or file.name == "playbook.js":
                writes[playbook / file.name] = file.read_text()
    sources = {
        name: writes.get(
            playbook / name,
            (playbook / name).read_text()
            if (playbook / name).exists()
            else (bundled / name).read_text(),
        )
        for name in recipe["pipelines"]["krea2"]["files"]
    }
    sources["tools.json"] = json.dumps(
        writes.get(playbook / "tools.json", json.loads((playbook / "tools.json").read_text()))
    )
    sources["recipe.json"] = json.dumps(recipe)
    sources["krea2.json"] = json.dumps(config)
    pipeline = {"id": "krea2", **recipe["pipelines"]["krea2"], "sources": sources}
    records = []
    diagnostics = []
    for user in (data / "users").iterdir():
        assets = user / "assets"
        rows = [(file, json.loads(file.read_text())) for file in assets.glob("*.meta.json")]
        by_hash = {row.get("sha256"): assets / row["storageKey"] for _, row in rows}
        for file, row in rows:
            provenance = row.get("provenance") or {}
            p = provenance.get("parameters") or {}
            if provenance.get("tool") not in {"generate_image", "edit_image"} or p.get(
                "image_generation"
            ):
                continue
            original_record = copy.deepcopy(row)
            settings, graph, store = None, None, None
            for root in stores:
                folder = root / "jobs" / str(provenance.get("backend_job_id", ""))
                if (folder / "settings.json").exists() and (folder / "workflow.json").exists():
                    settings = json.loads((folder / "settings.json").read_text())
                    graph = json.loads((folder / "workflow.json").read_text())
                    store = root
                    break
            model = settings.get("model") if settings else p.get("model")
            choices = [key for key, value in recipe["models"].items() if value["filename"] == model]
            if not choices:
                continue  # Other model families were already unavailable; preserve their records.
            p["model_id"] = choices[0]
            if graph is None:
                reason = (
                    "Retained backend workflow is unavailable; "
                    "restore the original backend job to enable regeneration"
                )
                diagnostics.append({"file": str(file), "reason": reason})
                p["image_generation_error"] = reason
                if row != original_record:
                    writes[file] = row
                continue
            refs = [node for node in graph.values() if node["class_type"] == "LoadImage"]
            hashes = settings.get("reference_sha256", [])
            source = None
            for index, node in enumerate(refs):
                original = store / "input" / node["inputs"]["image"]
                expected_hash = hashes[index] if index < len(hashes) else None
                candidates = [original, by_hash.get(expected_hash)]
                candidate = next(
                    (
                        path
                        for path in candidates
                        if path
                        and path.is_file()
                        and (
                            not expected_hash
                            or hashlib.sha256(path.read_bytes()).hexdigest() == expected_hash
                        )
                    ),
                    None,
                )
                if candidate and candidate.is_file():
                    source = str(candidate)
                else:
                    reason = (
                        "Original reference image is unavailable; "
                        "restore its recorded reference_sha256 before regeneration"
                    )
                    diagnostics.append({"file": str(file), "reason": reason})
                    p["image_generation_error"] = reason
                    p["retained_workflow"] = graph
                    p["retained_settings"] = settings
                    if row != original_record:
                        writes[file] = row
                    break
            else:
                p.pop("image_generation_error", None)
                p.pop("retained_workflow", None)
                p.pop("retained_settings", None)
                frozen = copy.deepcopy(settings)
                frozen.update(
                    operation="edit" if provenance["tool"] == "edit_image" else "generate",
                    model_id=choices[0],
                    workflow=graph,
                )
                known = {
                    adapter["filename"]: adapter
                    for adapter in (settings.get("adapters") or p.get("adapters") or [])
                }
                adapters = []
                for key, node in graph.items():
                    if node["class_type"] != "LoraLoaderModelOnly" or key in {"20", "30"}:
                        continue
                    name = node["inputs"]["lora_name"]
                    adapters.append(
                        {
                            **known.get(name, {"id": name}),
                            "filename": name,
                            "strength": node["inputs"]["strength_model"],
                        }
                    )
                frozen["adapters"] = p["adapters"] = adapters
                style = settings.get("style")
                if style:
                    previous = p.get("style")
                    style = {**(previous if isinstance(previous, dict) else {}), **style}
                frozen["style"] = p["style"] = style
                if source:
                    frozen["input_path"] = source
                frozen.update(
                    filename=row["filename"],
                    alt=p.get("alt", row["filename"]),
                    nsfw=row.get("nsfw", False),
                )
                generation = {
                    "pipeline": pipeline,
                    "recipe": recipe,
                    "settings": frozen,
                    "parameters": copy.deepcopy(p),
                    "source_sha256": hashlib.sha256(Path(source).read_bytes()).hexdigest()
                    if source
                    else None,
                }
                p["image_generation"] = generation
                p["model_id"] = choices[0]
                provenance["parameters"] = p
                if row != original_record:
                    writes[file] = row
                records.append(str(file))
    return writes, records, diagnostics


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--playbook", type=Path, required=True)
    parser.add_argument("--data", type=Path, default=Path.home() / ".clara")
    parser.add_argument("--store", type=Path, action="append", required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    for root in args.store:
        for path in (root / "jobs").glob("*/job.json"):
            if json.loads(path.read_text())["status"] not in {"completed", "failed", "cancelled"}:
                raise RuntimeError("Wait for image jobs to finish before migration: " + str(path))
    writes, records, diagnostics = plan(args.playbook, args.data, args.store, Path(__file__).parent)
    print(
        json.dumps(
            {
                "apply": args.apply,
                "files": len(writes),
                "media": len(records),
                "diagnostics": diagnostics,
            }
        )
    )
    if args.apply:
        # Publish the new recipe only after its scripts, config, and media snapshots.
        # An interrupted upgrade can rerun against the previous recipe safely.
        for path in sorted(writes, key=lambda file: file == args.playbook / "recipe.json"):
            value = writes[path]
            path.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(value, str):
                atomic_write(path, value)
            else:
                atomic_json(path, value)


if __name__ == "__main__":
    main()
