#!/usr/bin/env python3
"""Provision persistent headless GNOME RDP and a loopback-only Guacamole gateway."""

import argparse
import json
import os
import pathlib
import secrets
import subprocess

IMAGE = (
    "docker.io/guacamole/guacd@sha256:"
    "f39258e35244b6bf79bc6ac4e60eee176aea6f6a5adb13e8c3090e48df8ae515"
)
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--user", required=True, help="Clara account allowed to open this desktop")
parser.add_argument(
    "--rdp-port",
    type=int,
    default=None,
    help="Choose a port blocked by the host firewall; Fedora Workstation permits 1025+ by default",
)
args = parser.parse_args()
if args.rdp_port is not None and not 1024 <= args.rdp_port <= 65535:
    parser.error("RDP port must be between 1024 and 65535")
home = pathlib.Path.home()
root = home / ".clara"
folder = root / "desktop"
folder.mkdir(mode=0o700, parents=True, exist_ok=True)
config_path = root / "shared/desktop.json"
existing = json.loads(config_path.read_text()) if config_path.exists() else None
if existing and args.user not in existing["allowedUserIds"]:
    raise SystemExit("Account is not allowed by the existing desktop configuration.")
if existing and args.rdp_port is not None and args.rdp_port != existing["port"]:
    raise SystemExit("RDP port differs from the existing desktop configuration.")
port = existing["port"] if existing else (args.rdp_port or 1024)
key = folder / "rdp.key"
cert = folder / "rdp.crt"
if not key.exists() or not cert.exists():
    subprocess.run(
        [
            "openssl",
            "req",
            "-new",
            "-newkey",
            "rsa:3072",
            "-days",
            "730",
            "-nodes",
            "-x509",
            "-subj",
            "/CN=Clara desktop",
            "-out",
            str(cert),
            "-keyout",
            str(key),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
key.chmod(0o600)
username = existing["username"] if existing else "clara-desktop"
password = existing["password"] if existing else secrets.token_urlsafe(32)
# Never place credentials on a command line or in logs.
subprocess.run(
    ["grdctl", "--headless", "rdp", "set-credentials", username],
    input=password + "\n",
    text=True,
    check=True,
    stdout=subprocess.DEVNULL,
    timeout=20,
)
for command in [
    ["set-tls-key", str(key)],
    ["set-tls-cert", str(cert)],
    ["set-port", str(port)],
    ["disable-port-negotiation"],
    ["disable-view-only"],
]:
    subprocess.run(["grdctl", "--headless", "rdp", *command], check=True)
# GNOME's headless mode always creates a virtual monitor in the existing
# session. Its dedicated credential store works even while Login is locked.
subprocess.run(["podman", "pull", IMAGE], check=True)
unit = home / ".config/systemd/user/clara-desktop-gateway.service"
unit.parent.mkdir(parents=True, exist_ok=True)
unit.write_text(f"""[Unit]
Description=Clara desktop Guacamole gateway (loopback only)
After=network.target

[Service]
ExecStart=/usr/bin/podman run --rm --name clara-desktop-gateway \\
 --network host --entrypoint /opt/guacamole/sbin/guacd \\
 {IMAGE} -f -b 127.0.0.1 -l 4822
ExecStop=/usr/bin/podman stop -t 10 clara-desktop-gateway
Restart=on-failure
RestartSec=3
TimeoutStopSec=20

[Install]
WantedBy=default.target
""")
config = {
    "allowedUserIds": [args.user],
    "username": username,
    "password": password,
    "hostname": "127.0.0.1",
    "port": port,
    "guacdPort": 4822,
}
config_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
if not existing:
    fd = os.open(config_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as output:
        json.dump(config, output, indent=2)
        output.write("\n")
subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
subprocess.run(
    ["systemctl", "--user", "enable", "--now", "clara-desktop-gateway.service"], check=True
)
subprocess.run(["grdctl", "--headless", "rdp", "enable"], check=True)
# The two GNOME services conflict. Disable the keyring-dependent mode so it
# cannot take over again on the next automatic login.
subprocess.run(
    ["systemctl", "--user", "disable", "--now", "gnome-remote-desktop.service"], check=True
)
subprocess.run(
    ["systemctl", "--user", "enable", "--now", "gnome-remote-desktop-headless.service"],
    check=True,
)
# Reload file-backed credentials when repairing an already running installation.
subprocess.run(
    ["systemctl", "--user", "restart", "gnome-remote-desktop-headless.service"], check=True
)
print(
    json.dumps(
        {
            "configured": True,
            "account": args.user,
            "rdp_port": port,
            "gateway": "127.0.0.1:4822",
            "screen_share_mode": "extend",
            "keyring_required": False,
        }
    )
)
