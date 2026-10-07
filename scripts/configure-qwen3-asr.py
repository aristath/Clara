#!/usr/bin/env python3
"""Enable Qwen for existing voice-note/meeting uploads without changing supervision."""

from pathlib import Path

path = Path.home() / ".config/systemd/user/clara-tui-window.service"
source = path.read_text()
if "--env CLARA_ASR_BACKEND=qwen" not in source:
    marker = "--env TERM=xterm-256color"
    if marker not in source:
        raise SystemExit("Existing TUI unit has no recognized podman environment marker")
    backup = path.with_name("clara-tui-window.service.before-qwen-asr")
    if not backup.exists():
        backup.write_text(source)
    path.write_text(source.replace(marker, marker + " --env CLARA_ASR_BACKEND=qwen"))
print("Qwen ASR configured. Reload systemd and restart Clara after active chats finish.")
