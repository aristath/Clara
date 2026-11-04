#!/usr/bin/env python3
"""Execute a playbook script inside the inference router's supervised process group."""

import json
import subprocess
import sys

request = json.load(sys.stdin)
subprocess.run(
    [sys.executable, request["script"]],
    input=json.dumps(request["input"]),
    text=True,
    check=True,
)
