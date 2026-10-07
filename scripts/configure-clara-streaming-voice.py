#!/usr/bin/env python3
"""Install CPU ASR and independent routing without restarting services."""

import re
from pathlib import Path

directory = Path.home() / ".config/systemd/user"
for name, marker, flags in [
    (
        "qwen3-tts-b60.service",
        "--env PYTHONUNBUFFERED=1",
        {
            "QWEN_ASR_PERSISTENT_URL": "http://127.0.0.1:8894",
            "QWEN_ASR_DEVICE": "cpu",
        },
    ),
    (
        "clara-tui-window.service",
        "--env TERM=xterm-256color",
        {
            "CLARA_ASR_BACKEND": "qwen",
            "ASR_BASE_URL": "http://127.0.0.1:8894",
        },
    ),
]:
    path = directory / name
    source = path.read_text()
    backup = path.with_name(name + ".before-cpu-asr")
    if not backup.exists():
        backup.write_text(source)
    for key, value in flags.items():
        source = re.sub(r" --env " + key + r"=[^ \n]+", "", source)
        if marker not in source:
            raise SystemExit(f"{name} has no recognized environment marker")
        source = source.replace(marker, marker + f" --env {key}={value}")
    path.write_text(source)
unit = Path(__file__).with_name("qwen3-asr-cpu.service")
(directory / unit.name).write_text(unit.read_text())
print(
    "Reload systemd, disable the old GPU ASR unit, start CPU ASR, "
    "then restart idle gateway and Clara."
)
