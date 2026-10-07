#!/usr/bin/env python3
"""Install the resident ASR unit and update the existing gateway command, without restarting."""

from pathlib import Path

directory = Path.home() / ".config/systemd/user"
gateway = directory / "qwen3-tts-b60.service"
source = gateway.read_text()
marker = "--env PYTHONUNBUFFERED=1"
environment = "--env QWEN_ASR_PERSISTENT_URL=http://127.0.0.1:8894"
if environment not in source:
    if marker not in source:
        raise SystemExit("Existing gateway unit has no recognized environment marker")
    backup = gateway.with_name("qwen3-tts-b60.service.before-streaming-asr")
    if not backup.exists():
        backup.write_text(source)
    gateway.write_text(source.replace(marker, marker + " " + environment))
unit = Path(__file__).with_name("qwen3-asr-stream-b60.service")
(directory / unit.name).write_text(unit.read_text())
print(
    "Units installed. Reload systemd, restart the idle gateway, "
    "then enable/start qwen3-asr-stream-b60.service."
)
