#!/usr/bin/env python3
"""Explicit, resumable WAV-to-recipe migration. No audio or chat backups are created."""

import argparse
import base64
import hashlib
import json
import os
import re
import socket
import subprocess
import tempfile
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

MIME = "audio/vnd.clara.speech+json"
CONTROLS = {
    "seed",
    "do_sample",
    "temperature",
    "top_k",
    "top_p",
    "repetition_penalty",
    "max_new_tokens",
}
HEADERS = re.compile(r"^=== CHAT DIVIDER: [^\n]* ===\n", re.MULTILINE)


def encoded(value):
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected a regular file: {path.name}")
    return path.read_bytes()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic(path, data):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError("Refusing to replace a non-regular runtime file")
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=".speech-migration-", delete=False
    ) as tmp:
        temporary = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        temporary.replace(path)
        sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


def safe_name(name):
    if (
        not isinstance(name, str)
        or name in {"", ".", ".."}
        or Path(name).name != name
        or "\\" in name
    ):
        raise ValueError("Unsafe migration path")
    return name


def speech_input(record):
    provenance = record.get("provenance") or {}
    if provenance.get("tool") != "generate_speech" or record.get("deleted"):
        raise ValueError("Only identified generated speech can be migrated")
    params = provenance.get("parameters") or {}
    generation = params.get("generation") or {}
    text = next(
        (
            value
            for value in [params.get("text"), params.get("input"), provenance.get("prompt")]
            if isinstance(value, str) and value.strip()
        ),
        None,
    )
    if not text:
        raise ValueError("Original speech text is missing")
    if params.get("mode", generation.get("mode", "custom")) != "custom":
        raise ValueError("This migration is scoped to the audited CustomVoice recordings")
    options = generation.get("generation_options") or {}
    controls = {key: options.get(key, params.get(key)) for key in CONTROLS}
    controls["seed"] = generation.get("seed", params.get("seed"))
    seed = controls["seed"]
    if type(seed) is not int or not 0 <= seed <= 4294967295:
        raise ValueError("Original seed is missing or unsupported")
    # CUDA generated unsigned 32-bit seeds; the native CPU contract uses 31 bits.
    # Preserve the original in provenance and make its new replay seed stable.
    controls["seed"] = seed & 0x7FFFFFFF
    return {
        "input": text,
        "mode": "custom",
        "voice": generation.get("voice") or params.get("voice") or "Vivian",
        "language": generation.get("language") or params.get("language") or "English",
        "instructions": generation.get("instructions") or params.get("instructions") or "",
        **{key: value for key, value in controls.items() if value is not None},
    }


def patch_chat(text, records):
    """Replace AUDIO JSON bodies only. Dividers and every other byte stay intact."""
    headers = list(HEADERS.finditer(text))
    changes = []
    for index, header in enumerate(headers):
        if " - AUDIO - ID=" not in header[0]:
            continue
        start = header.end()
        end = headers[index + 1].start() if index + 1 < len(headers) else len(text)
        body = text[start:end]
        part = json.loads(body)
        record = records.get(part.get("assetId"))
        if not record:
            continue
        if part.get("type") != "audio":
            raise ValueError("Chat AUDIO divider contains a different part type")
        updated = {
            **part,
            "mimeType": MIME,
            "filename": record["filename"],
            "sizeBytes": record["sizeBytes"],
        }
        if part != updated:
            trailing = re.search(r"\s*$", body)[0]
            changes.append(
                (start, end, json.dumps(updated, indent=2, ensure_ascii=False) + trailing)
            )
    for start, end, replacement in reversed(changes):
        text = text[:start] + replacement + text[end:]
    return text, len(changes)


def request_json(url, data=None, headers=None):
    request = urllib.request.Request(
        url,
        data=encoded(data) if data is not None else None,
        headers={"content-type": "application/json", **(headers or {})},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def record_path(root, user, asset_id):
    return root / "users" / safe_name(user) / "assets" / (safe_name(asset_id) + ".meta.json")


def store_record(path, record):
    data = encoded(record)
    # Refresh an existing catalogue recovery record; never create a backup copy.
    recovery = path.with_name(path.name + ".bak")
    if recovery.exists():
        regular(recovery)
        atomic(recovery, data)
    atomic(path, data)


def publish(root, user, ids, tts_url, apply=True):
    plans = []
    for asset_id in ids:
        path = record_path(root, user, asset_id)
        before = regular(path)
        record = json.loads(before)
        if record["id"] != asset_id:
            raise ValueError("Asset ID does not match its catalogue record")
        if record["mimeType"] == MIME:
            if "speech_migration" not in record:
                raise ValueError("Asset is already a recipe outside this migration")
            recipe_bytes = regular(path.parent / safe_name(record["storageKey"]))
            if digest(recipe_bytes) != record["sha256"]:
                raise ValueError("Published recipe changed")
            plans.append((path, before, record, recipe_bytes))
            continue
        if record["mimeType"] != "audio/wav":
            raise ValueError("Only audited WAV speech assets can be migrated")
        if record["storageKey"] != asset_id + ".wav":
            raise ValueError("The original filename does not match the approved asset ID")
        audio = regular(path.parent / safe_name(record["storageKey"]))
        if digest(audio) != record["sha256"] or len(audio) != record["sizeBytes"]:
            raise ValueError("Original recording differs from its catalogue record")
        prepared = request_json(tts_url + "/v1/audio/speech/prepare", speech_input(record))
        previous = record["provenance"]["parameters"]["generation"]
        identity = prepared["identity"]
        if identity["model"] != previous["model"] or identity["revision"] != previous["revision"]:
            raise ValueError("The current speech checkpoint does not match the original")
        recipe_bytes = encoded({"format": "clara-speech-v1", **prepared})
        migrated = {
            **record,
            "storageKey": asset_id + ".speech.json",
            "mimeType": MIME,
            "filename": Path(record["filename"]).stem + ".json",
            "sizeBytes": len(recipe_bytes),
            "sha256": digest(recipe_bytes),
            "speech_migration": {
                "original": {
                    key: record[key]
                    for key in ["storageKey", "filename", "mimeType", "sizeBytes", "sha256"]
                }
            },
        }
        destination = path.parent / migrated["storageKey"]
        if destination.exists() and regular(destination) != recipe_bytes:
            raise ValueError("An unrelated file occupies the recipe destination")
        plans.append((path, before, migrated, recipe_bytes))

    records = {record["id"]: record for _, _, record, _ in plans}
    chats = []
    for path in (root / "users").glob("*/chats/**/*.md"):
        original = regular(path)
        text = original.decode()
        if not any(asset_id in text for asset_id in ids):
            continue
        updated, count = patch_chat(text, records)
        if count:
            chats.append((path, original, updated.encode(), count))
    # All validation and planning precede publication. Originals remain untouched.
    if not apply:
        return {
            "validated": len(plans),
            "chat_files": len(chats),
            "audio_parts_to_update": sum(item[3] for item in chats),
            "audio_files_deleted": 0,
        }
    for path, before, record, recipe_bytes in plans:
        if regular(path) != before:
            raise ValueError("Asset metadata changed during planning")
        atomic(path.parent / record["storageKey"], recipe_bytes)
        store_record(path, record)
    for path, original, updated, _ in chats:
        if regular(path) != original:
            raise ValueError("Chat changed during migration")
        atomic(path, updated)
    return {
        "published": len(plans),
        "chat_files": len(chats),
        "audio_parts_updated": sum(item[3] for item in chats),
        "audio_files_deleted": 0,
    }


def verify_replay(base_url, asset_id, headers):
    request = urllib.request.Request(
        base_url + "/api/audio/speech/" + asset_id, data=b"{}", headers=headers
    )
    total, completion = 0, None
    with urllib.request.urlopen(request, timeout=900) as response:
        for line in response:
            if len(line) > 65536:
                raise ValueError("Invalid replay event size")
            event = json.loads(line)
            if completion is not None:
                raise ValueError("Replay continued after completion")
            if event.get("type") == "audio":
                pcm = base64.b64decode(event["pcm"], validate=True)
                total += len(pcm)
                if len(pcm) % 2 or total > 32 * 1024 * 1024:
                    raise ValueError("Invalid replay PCM")
            elif event.get("type") == "done":
                completion = event["metadata"]
            else:
                raise ValueError("Speech replay failed")
    if (
        not total
        or not completion
        or completion.get("device") != "cpu"
        or completion.get("sample_rate") != 24000
        or completion.get("finish_reason") != "stop"
    ):
        raise ValueError("Speech replay did not finish completely")
    return completion


def finalize(root, user, ids, base_url):
    token = json.loads(regular(root / "shared/service-auth.json"))["token"]
    headers = {
        "x-clara-service-token": token,
        "x-clara-service-user": user,
        "content-type": "application/json",
    }
    removed, freed = 0, 0
    for asset_id in ids:
        path = record_path(root, user, asset_id)
        before = regular(path)
        record = json.loads(before)
        if record["mimeType"] != MIME or "speech_migration" not in record:
            raise ValueError("Publish the approved speech recipe before finalizing")
        recipe_bytes = regular(path.parent / safe_name(record["storageKey"]))
        if digest(recipe_bytes) != record["sha256"]:
            raise ValueError("Speech recipe changed")
        recipe = json.loads(recipe_bytes)
        migration = record["speech_migration"]
        original = migration["original"]
        if record["id"] != asset_id or original["storageKey"] != asset_id + ".wav":
            raise ValueError("The original filename does not match the approved asset ID")
        audio_path = path.parent / safe_name(original["storageKey"])
        if audio_path.exists() and digest(regular(audio_path)) != original["sha256"]:
            raise ValueError("Original recording changed; refusing deletion")
        meta = request_json(base_url + "/api/assets/" + asset_id + "?meta=1", headers=headers)
        if meta["mimeType"] != MIME or meta["sizeBytes"] != len(recipe_bytes):
            raise ValueError("Core did not resolve the migrated attachment")
        if migration.get("verified_recipe_sha256") != record["sha256"]:
            completion = verify_replay(base_url, asset_id, headers)
            if completion.get("seed") != recipe["input"]["seed"]:
                raise ValueError("Replay did not use the saved seed")
            if regular(path) != before:
                raise ValueError("Asset metadata changed during verification")
            record["speech_migration"] = {**migration, "verified_recipe_sha256": record["sha256"]}
            store_record(path, record)
        # Persist the verification before unlinking. A restart can finish cleanup
        # without either resynthesizing a validated recipe or losing an original.
        if audio_path.exists():
            audio = regular(audio_path)
            if digest(audio) != original["sha256"]:
                raise ValueError("Original recording changed during verification")
            audio_path.unlink()
            sync_directory(audio_path.parent)
            removed += 1
            freed += len(audio)
        print(
            json.dumps({"id": asset_id, "replay_verified": True, "original_removed": True}),
            flush=True,
        )
    return {
        "recipes_verified": len(ids),
        "audio_files_deleted": removed,
        "logical_bytes_removed": freed,
    }


def core_stopped(base_url):
    state = subprocess.run(
        ["systemctl", "--user", "show", "clara.service", "-p", "ActiveState", "-p", "MainPID"],
        capture_output=True,
        text=True,
        check=False,
    )
    fields = dict(line.split("=", 1) for line in state.stdout.splitlines() if "=" in line)
    if (
        state.returncode
        or fields.get("ActiveState") not in {"inactive", "failed"}
        or fields.get("MainPID") != "0"
    ):
        return False
    target = urlparse(base_url)
    try:
        with socket.create_connection((target.hostname, target.port or 3000), timeout=1):
            return False
    except ConnectionRefusedError:
        return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["check", "publish", "finalize"])
    parser.add_argument("--root", type=Path, default=Path.home() / ".clara")
    parser.add_argument("--user", required=True)
    parser.add_argument("--ids", nargs="+", required=True)
    parser.add_argument("--tts-url", default="http://127.0.0.1:8898")
    parser.add_argument("--core-url", default="http://127.0.0.1:3000")
    args = parser.parse_args()
    if len(set(args.ids)) != len(args.ids):
        parser.error("Duplicate asset IDs")
    if args.phase in {"check", "publish"}:
        if args.phase == "publish" and not core_stopped(args.core_url):
            parser.error("Wait for idle work and stop clara.service before publishing")
        result = publish(
            args.root, args.user, args.ids, args.tts_url.rstrip("/"), apply=args.phase == "publish"
        )
    else:
        result = finalize(args.root, args.user, args.ids, args.core_url.rstrip("/"))
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
