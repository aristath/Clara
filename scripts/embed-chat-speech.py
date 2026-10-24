#!/usr/bin/env python3
"""Move owned speech recipes into chat AUDIO metadata, then remove verified media copies."""

import argparse
import base64
import json
import re
import runpy
import urllib.request
from pathlib import Path

files = runpy.run_path(str(Path(__file__).with_name("migrate-speech-recordings.py")))
MIME = files["MIME"]
regular, atomic, digest = files["regular"], files["atomic"], files["digest"]
HEADERS = files["HEADERS"]


def settings(source):
    return {
        key: value
        for key, value in source.items()
        if key
        in {"mode", "language", "voice", "instructions", "voice_description", "voice_clone_prompt"}
        and value
    }


def speech_data(value):
    source = value["input"] if value.get("format") == "clara-speech-v1" else value
    text = source.get("input") if value.get("format") == "clara-speech-v1" else source.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Missing speech text")
    if source.get("reference_audio"):
        raise ValueError("Convert the old clone reference to a compact voice prompt first")
    return {"text": text, "mode": "custom", "language": "English", **settings(source)}


def plan(root, user):
    directory = root / "users" / files["safe_name"](user) / "assets"
    assets, upgrades = {}, []
    for path in directory.glob("*.meta.json"):
        record = json.loads(regular(path))
        if record.get("mimeType") != MIME or record.get("deleted"):
            continue
        recipe_bytes = regular(directory / files["safe_name"](record["storageKey"]))
        if digest(recipe_bytes) != record["sha256"]:
            raise ValueError("Speech recipe changed")
        original = json.loads(recipe_bytes)
        speech = speech_data(original)
        assets[record["id"]] = (record, speech)
        if original != speech:
            upgrades.append((path, record, speech))
    chats, references, keep = [], {}, set()
    for path in (root / "users").glob("*/chats/**/*.md"):
        original = regular(path)
        text = original.decode()
        if not any(asset_id in text for asset_id in assets):
            continue
        metadata = json.loads(text[4 : text.index("\n---\n", 4)])
        owner = path.relative_to(root / "users").parts[0]
        headers, changes = list(HEADERS.finditer(text)), []
        for index, header in enumerate(headers):
            start = header.end()
            end = headers[index + 1].start() if index + 1 < len(headers) else len(text)
            body = text[start:end]
            if " - AUDIO - ID=" not in header[0]:
                keep.update(asset_id for asset_id in assets if "/api/assets/" + asset_id in body)
                continue
            part = json.loads(body)
            asset_id = part.get("assetId")
            if asset_id not in assets:
                continue
            speech = assets[asset_id][1]
            if part.get("speech") is not None and (
                part["speech"] != settings(speech) or part.get("transcript") != speech["text"]
            ):
                raise ValueError("Message and media speech choices disagree")
            updated = {
                **part,
                "speech": settings(speech),
                "transcript": speech["text"],
                "filename": "Speech",
                "sizeBytes": None,
            }
            updated.pop("recipe", None)
            updated.pop("url", None)
            if updated != part:
                trailing = re.search(r"\s*$", body)[0]
                changes.append(
                    (start, end, json.dumps(updated, ensure_ascii=False, indent=2) + trailing)
                )
            references.setdefault(asset_id, []).append((owner, metadata["id"]))
        for start, end, replacement in reversed(changes):
            text = text[:start] + replacement + text[end:]
        if changes:
            chats.append((path, original, text.encode()))
    # Standalone narration and explicit old links remain independently usable.
    for path in directory.glob("*.meta.json"):
        record = json.loads(regular(path))
        if record["id"] in assets or record.get("deleted"):
            continue
        mime = record.get("mimeType", "")
        if "json" in mime or mime.startswith("text/"):
            text = regular(directory / files["safe_name"](record["storageKey"])).decode(
                errors="replace"
            )
            keep.update(asset_id for asset_id in assets if asset_id in text)
    return (
        chats,
        {key: (assets[key], refs) for key, refs in references.items() if key not in keep},
        upgrades,
    )


def publish(root, user, apply):
    chats, removable, upgrades = plan(root, user)
    if apply:
        for path, record, speech in upgrades:
            if json.loads(regular(path)) != record:
                raise ValueError("Speech media changed during planning")
            data = files["encoded"](speech)
            atomic(path.parent / record["storageKey"], data)
            files["store_record"](path, {**record, "sha256": digest(data), "sizeBytes": len(data)})
        for path, before, after in chats:
            if regular(path) != before:
                raise ValueError("Chat changed during planning")
            atomic(path, after)
    return {"chat_files": len(chats), "independent_media_copies": len(removable), "applied": apply}


def replay(base_url, asset_id, session_id, headers):
    request = urllib.request.Request(
        base_url + "/api/audio/speech/" + asset_id,
        data=json.dumps({"sessionId": session_id}).encode(),
        headers=headers,
    )
    size, done = 0, None
    with urllib.request.urlopen(request, timeout=900) as response:
        for line in response:
            event = json.loads(line)
            if done is not None:
                raise ValueError("Speech continued after completion")
            if event.get("type") == "audio":
                size += len(base64.b64decode(event["pcm"], validate=True))
            elif event.get("type") == "done":
                done = event["metadata"]
            else:
                raise ValueError("Embedded speech replay failed")
    if not size or not done or done.get("device") != "cpu" or done.get("finish_reason") != "stop":
        raise ValueError("Embedded speech replay did not finish successfully")


def cleanup(root, user, base_url):
    chats, removable, upgrades = plan(root, user)
    if chats or upgrades:
        raise ValueError("Publish all chat recipes before removing media copies")
    token = json.loads(regular(root / "shared/service-auth.json"))["token"]
    removed = 0
    for asset_id, ((record, speech), references) in removable.items():
        # Each owning chat must expose the recipe through its real read API.
        for owner, session_id in set(references):
            headers = {
                "x-clara-service-token": token,
                "x-clara-service-user": owner,
                "content-type": "application/json",
            }
            messages = files["request_json"](
                base_url + "/api/sessions/" + session_id + "/messages", headers=headers
            )
            parts = [
                part
                for message in messages
                for part in message["content"]["parts"]
                if part.get("type") == "audio" and part.get("assetId") == asset_id
            ]
            if not parts or any(
                part.get("speech") != settings(speech) or part.get("transcript") != speech["text"]
                for part in parts
            ):
                raise ValueError("Chat API did not retain the text and speech choices")
        owner, session_id = references[0]
        replay(
            base_url,
            asset_id,
            session_id,
            {
                "x-clara-service-token": token,
                "x-clara-service-user": owner,
                "content-type": "application/json",
            },
        )
        directory = root / "users" / user / "assets"
        current = json.loads(regular(directory / (asset_id + ".meta.json")))
        if current != record:
            raise ValueError("Media changed during replay verification")
        request = urllib.request.Request(
            base_url + "/api/media/" + asset_id,
            method="DELETE",
            headers={"x-clara-service-token": token, "x-clara-service-user": user},
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            if not json.load(response).get("ok"):
                raise ValueError("Media copy was not removed")
        removed += 1
        print(
            json.dumps({"id": asset_id, "chat_replay_verified": True, "media_copy_removed": True}),
            flush=True,
        )
    return {"media_copies_removed": removed}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["check", "publish", "cleanup"])
    parser.add_argument("--root", type=Path, default=Path.home() / ".clara")
    parser.add_argument("--user", required=True)
    parser.add_argument("--core-url", default="http://127.0.0.1:3000")
    args = parser.parse_args()
    if args.phase == "publish" and not files["core_stopped"](args.core_url):
        parser.error("Stop idle Core before publishing chat metadata")
    result = (
        cleanup(args.root, args.user, args.core_url)
        if args.phase == "cleanup"
        else publish(args.root, args.user, args.phase == "publish")
    )
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
