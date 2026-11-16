#!/usr/bin/env python3
"""Install the dedicated native screen over Clara's USB network. No backups or model changes."""

import argparse
import base64
import getpass
import io
import ipaddress
import json
import re
import subprocess
import tarfile
from pathlib import Path

# This installer runs on the workstation. Its payload and optional password go to
# Clara over SSH stdin, then into the USB phone; credentials never enter argv or logs.


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="clara.local")
    parser.add_argument("--phone", default="172.16.42.1")
    parser.add_argument("--core-usb", default="172.16.42.2")
    parser.add_argument("--user", default=getpass.getuser())
    parser.add_argument("--skip-packages", action="store_true")
    parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read the phone password from stdin instead of prompting",
    )
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*", args.user):
        parser.error("Invalid phone username")
    for address in (args.phone, args.core_usb):
        if ipaddress.ip_address(address).version != 4:
            parser.error("The USB link requires IPv4 addresses")
    root = Path(__file__).resolve().parents[1] / "apps/clara-display"
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as tar:
        for name in ["main.py", "face.py", "protocol.py", "gallery.py"]:
            tar.add(root / name, arcname=name)
    if args.password_stdin:
        import sys

        password = sys.stdin.readline().rstrip("\n")
    else:
        password = getpass.getpass("Phone password (not stored): ")
    payload = {
        "user": args.user,
        "phone": args.phone,
        "core_usb": args.core_usb,
        "password": password or None,
        "packages": not args.skip_packages,
        "archive": base64.b64encode(archive.getvalue()).decode(),
        "service": base64.b64encode((root / "clara-display.service").read_bytes()).decode(),
        "rules": base64.b64encode((root / "99-clara-display.rules").read_bytes()).decode(),
    }
    subprocess.run(
        [
            "ssh",
            "-o",
            "BatchMode=yes",
            args.host,
            "python3 -c "
            + __import__("shlex").quote(
                Path(__file__).with_name("provision-clara-display-host.py").read_text()
            ),
        ],
        input=json.dumps(payload).encode(),
        check=True,
    )


if __name__ == "__main__":
    main()
