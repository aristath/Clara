#!/usr/bin/env python3
"""Inventory Clara-owned media stores and remove only proven, unchanged orphans.

Run without --apply to write a reviewable manifest. Applying requires the media
services to be stopped, no open target files, and unchanged ownership/reference
sources. Models, source trees and arbitrary paths are never cleanup targets.
"""

import argparse
import hashlib
import json
import os
import re
import stat
from pathlib import Path

from clara_media_cleanup import render_input_pattern

TERMINAL = {"completed", "succeeded", "failed", "cancelled", "unknown"}
UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def facts(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"Not a regular file: {path}")
    return {"size": info.st_size, "mtime_ns": info.st_mtime_ns, "inode": info.st_ino}


def roots(home):
    return {
        "image_jobs": home / "clara-media-cuda/image/jobs",
        "legacy_image_jobs": home / "qwen-image21-b60/int8-comfy/jobs",
        "legacy_image_output": home / "qwen-image21-b60/int8-comfy/output",
        "legacy_image_input": home / "qwen-image21-b60/int8-comfy/input",
        "image_output": home / "clara-media-cuda/image/output",
        "krea_output": home / "clara-media-cuda/krea/output",
        "image_input": home / "clara-media-cuda/image/input",
        "krea_input": home / "clara-media-cuda/krea/input",
        "video_jobs": home / "minimax-h3-b60/comfy-xpu/video-jobs",
        "video_output": home / "minimax-h3-b60/comfy-xpu/output",
        "video_input": home / "minimax-h3-b60/comfy-xpu/input",
        "wan_output": home / "clara-media-cuda/wan/output",
        "wan_input": home / "clara-media-cuda/wan/input",
    }


def inventory(home):
    home = home.resolve()
    data = home / ".clara"
    runtime = roots(home)
    for root in [data, *runtime.values()]:
        for ancestor in [root, *root.parents]:
            if ancestor == home.parent:
                break
            if ancestor.is_symlink():
                raise ValueError(f"Symlinked media root: {ancestor}")
    records, metadata, retained, candidates = [], {}, [], {}
    sources = {}
    references = []
    pending = []
    configuration = []

    def source(path):
        info = facts(path)
        text = path.read_text()
        sources[str(path)] = {**info, "sha256": hashlib.sha256(text.encode()).hexdigest()}
        return text

    # Fail closed on unreadable ownership data. Both copies are protection roots.
    for directory in (data / "users").glob("*/assets"):
        if directory.is_symlink():
            raise ValueError(f"Symlinked media store: {directory}")
        for path in directory.glob("*.meta.json"):
            record = json.loads(source(path))
            if record["id"] + ".meta.json" != path.name:
                raise ValueError(f"Invalid media identity: {path}")
            storage = record["storageKey"]
            if Path(storage).name != storage or storage in {".", ".."}:
                raise ValueError(f"Invalid media storage key: {path}")
            record["_metadata"] = str(path)
            record["_file"] = str(directory / storage)
            records.append(record)
            metadata[str(path)] = record
            backup = Path(str(path) + ".bak")
            if backup.exists():
                source(backup)
    # Canonical configuration, chats and pending tool work protect unindexed bytes.
    # Asset metadata itself must not count as an independent use of that asset.
    for root in [data / "users", data / "shared", data / "playbooks"]:
        for path in root.rglob("*") if root.exists() else []:
            if path.is_symlink():
                retained.append({"path": str(path), "reason": "symlink"})
                continue
            if not path.is_file() or path.suffix not in {".json", ".md"}:
                continue
            relative = path.relative_to(data).parts
            if "assets" in relative or "artifacts" in relative or "run-logs" in relative:
                continue
            text = source(path)
            references.append(text)
            if "chats" not in relative:
                configuration.append(text)
            if "tool-jobs" in relative:
                pending.append(text)
    runtime_state = data / "playbook-runtime"
    active_runs = []
    for path in runtime_state.glob("*/*/*/meta.json"):
        text = source(path)
        raw = json.loads(text)
        value = raw.get("value", raw)
        if value.get("status") in {"queued", "claimed", "running", "waiting"}:
            pending.append(text)
            active_runs.extend(str(value[k]) for k in ["id", "runId", "run_id"] if value.get(k))
    for path in (data / "playbooks/artifacts").rglob("*.json"):
        if any(run_id in str(path) for run_id in active_runs):
            pending.append(source(path))
    references = "\n".join(references)
    pending = "\n".join([*pending, *configuration])
    owned_backend = {
        r.get("provenance", {}).get("backend_job_id")
        for r in records
        if isinstance(r.get("provenance"), dict) and not r.get("deleted")
    }
    owned_paths = {r["_file"] for r in records}
    protected_files = {}
    for record in records:
        path = Path(record["_file"])
        if path.is_file():
            protected_files[str(path)] = {**facts(path), "sha256": sha(path)}
        elif record["id"] in references:
            retained.append(
                {"path": record["_metadata"], "reason": "missing media, still referenced"}
            )
        else:
            for suffix in ["", ".bak"]:
                file = Path(record["_metadata"] + suffix)
                if file.exists():
                    candidates[str(file)] = "unreferenced metadata with missing media"
    for directory in (data / "users").glob("*/assets"):
        for path in directory.iterdir():
            if not path.is_file() or path.is_symlink() or ".meta.json" in path.name:
                continue
            if str(path) in owned_paths:
                continue
            if path.stem in references or str(path) in references:
                retained.append({"path": str(path), "reason": "unindexed file, still referenced"})
            else:
                candidates[str(path)] = "unindexed media file with no references"

    known, orphan_jobs = {}, set()
    for label in ["image_jobs", "legacy_image_jobs", "video_jobs"]:
        kind = "video" if label == "video_jobs" else "image"
        root = runtime[label]
        for path in root.glob("*/job.json") if root.exists() else []:
            value = json.loads(source(path))
            job_id = value.get("id")
            if job_id != path.parent.name or not re.fullmatch(
                r"[a-zA-Z0-9_-]{1,100}", job_id or ""
            ):
                raise ValueError(f"Invalid backend job identity: {path}")
            previous = known.get((kind, job_id))
            status = value["status"]
            known[kind, job_id] = (
                previous if previous is not None and previous not in TERMINAL else status
            )
            if status not in TERMINAL or job_id in owned_backend or job_id in pending:
                retained.append(
                    {"path": str(path.parent), "reason": "owned output or unfinished job"}
                )
    orphan_jobs = {
        (kind, job_id)
        for (kind, job_id), status in known.items()
        if status in TERMINAL and job_id not in owned_backend and job_id not in pending
    }
    targets = []
    for kind, job_id in orphan_jobs:
        labels = ["image_jobs", "legacy_image_jobs"] if kind == "image" else ["video_jobs"]
        for label in labels:
            targets.append((runtime[label] / job_id, "retired backend job without a media owner"))
        labels = ["image", "krea", "legacy_image"] if kind == "image" else ["video", "wan"]
        for label in labels:
            name = job_id if kind == "image" else "tool-" + job_id
            targets.append((runtime[label + "_output"] / name, "unowned terminal render output"))
            for path in runtime[label + "_input"].glob("*"):
                if render_input_pattern(kind, job_id).fullmatch(path.name):
                    targets.append((path, "copied input belonging to an orphaned render"))
    for label in [
        "image_output",
        "krea_output",
        "legacy_image_output",
        "video_output",
        "wan_output",
    ]:
        root = runtime[label]
        for path in root.iterdir() if root.exists() else []:
            kind = (
                "image"
                if label in {"image_output", "krea_output", "legacy_image_output"}
                else "video"
            )
            match = re.fullmatch(
                r"([a-f0-9]{32})" if kind == "image" else "tool-(" + UUID + ")", path.name
            )
            job_id = match[1] if match else None
            if (
                job_id
                and job_id not in owned_backend
                and job_id not in pending
                and ((kind, job_id) in orphan_jobs or (kind, job_id) not in known)
            ):
                targets.append((path, "generated output without a media owner or pending job"))
            elif not match:
                retained.append({"path": str(path), "reason": "unrecognised output ownership"})
    for label in ["image_input", "krea_input", "legacy_image_input", "video_input", "wan_input"]:
        kind = "image" if label in {"image_input", "krea_input", "legacy_image_input"} else "video"
        root = runtime[label]
        for path in root.iterdir() if root.exists() else []:
            prefix = r"([a-f0-9]{32})-" if kind == "image" else "tool-(" + UUID + ")-"
            match = re.match(prefix, path.name)
            if not match or not path.is_file() or path.is_symlink():
                continue
            job_id = match[1]
            if (
                job_id not in owned_backend
                and job_id not in pending
                and ((kind, job_id) in orphan_jobs or (kind, job_id) not in known)
            ):
                targets.append((path, "copied input belonging to an orphaned render"))
    directories = []
    for path, reason in targets:
        if not path.exists():
            continue
        if path.is_symlink():
            raise ValueError(f"Symlinked cleanup target: {path}")
        if path.is_dir():
            for child in path.rglob("*"):
                if child.is_symlink():
                    raise ValueError(f"Symlink inside cleanup target: {child}")
                if child.is_dir():
                    directories.append(str(child))
                elif child.is_file():
                    candidates[str(child)] = reason
                else:
                    raise ValueError(f"Nonregular cleanup target: {child}")
            directories.append(str(path))
        else:
            candidates[str(path)] = reason
    files = [
        {"path": p, "reason": reason, **facts(Path(p))} for p, reason in sorted(candidates.items())
    ]
    return {
        "version": 1,
        "home": str(home),
        "files": files,
        "directories": sorted(set(directories), key=lambda p: (-len(Path(p).parts), p)),
        "sources": sources,
        "protected_files": protected_files,
        "retained": retained,
        "summary": {
            "files": len(files),
            "bytes": sum(p["size"] for p in files),
            "retained": len(retained),
        },
    }


def apply(plan):
    home = Path(plan["home"]).resolve()
    # Recompute ownership immediately before applying; a stale plan cannot remove new uses.
    fresh = inventory(home)
    assert fresh["files"] == plan["files"] and fresh["directories"] == plan["directories"], (
        "Ownership changed; rescan"
    )
    assert fresh["sources"] == plan["sources"], "Reference data changed; rescan"
    targets = {entry["path"] for entry in plan["files"]}
    for process in Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            if process.stat().st_uid != os.getuid():
                continue
            for fd in (process / "fd").iterdir():
                try:
                    destination = os.readlink(fd).removesuffix(" (deleted)")
                    assert destination not in targets, f"Cleanup target is open: {destination}"
                except FileNotFoundError:
                    pass
        except (FileNotFoundError, PermissionError):
            continue
    # All paths come from the freshly recomputed allowlisted inventory, never caller paths.
    for entry in fresh["files"]:
        path = Path(entry["path"])
        assert facts(path) == {k: entry[k] for k in ["size", "mtime_ns", "inode"]}, (
            "File changed; rescan"
        )
        path.unlink()
    for name in fresh["directories"]:
        Path(name).rmdir()
    for name, expected in plan["protected_files"].items():
        path = Path(name)
        assert {**facts(path), "sha256": sha(path)} == expected, f"Owned media changed: {path}"
    assert all(not Path(entry["path"]).exists() for entry in fresh["files"])
    return {
        "deleted_files": len(fresh["files"]),
        "deleted_bytes": fresh["summary"]["bytes"],
        "owned_media_preserved": len(plan["protected_files"]),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=Path.home())
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.apply:
        result = apply(json.loads(args.manifest.read_text()))
    else:
        plan = inventory(args.home)
        args.manifest.write_text(json.dumps(plan, indent=2) + "\n")
        result = plan["summary"]
    print(json.dumps(result))


if __name__ == "__main__":
    main()
