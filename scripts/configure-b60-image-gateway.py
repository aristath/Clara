#!/usr/bin/env python3
"""Move the existing B60 image backend behind the shared GPU gateway, idempotently.

Run only after current image jobs finish. Does not restart services or alter models.
"""

import os
from pathlib import Path

script = Path.home() / "qwen-image21-b60" / "run.sh"
original = script.read_text()
old = "--listen-ip 0.0.0.0 --listen-port 1234"
new = "--listen-ip 127.0.0.1 --listen-port 1235"
if new in original:
    print("Image backend already configured for the B60 gateway")
elif original.count(old) == 1:
    backup = script.with_name("run.sh.before-tts-gateway")
    if not backup.exists():
        backup.write_text(original)
        backup.chmod(script.stat().st_mode & 0o777)
    temporary = script.with_suffix(".tts-tmp")
    temporary.write_text(original.replace(old, new))
    temporary.chmod(script.stat().st_mode & 0o777)
    os.replace(temporary, script)
    print(f"Image backend moved to private loopback port 1235; backup: {backup}")
else:
    raise SystemExit("Unexpected image run.sh: review the bind address instead of modifying it")
