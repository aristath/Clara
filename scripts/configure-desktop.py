#!/usr/bin/env python3
"""Provision GNOME desktop sharing and a loopback-only Guacamole gateway as the desktop user."""

import argparse
import datetime
import json
import os
import pathlib
import secrets
import subprocess

from gi.repository import Gio

IMAGE = (
    "docker.io/guacamole/guacd@sha256:"
    "f39258e35244b6bf79bc6ac4e60eee176aea6f6a5adb13e8c3090e48df8ae515"
)
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--user", required=True, help="Clara account allowed to open this desktop")
parser.add_argument(
    "--rdp-port",
    type=int,
    default=1024,
    help="Choose a port blocked by the host firewall; Fedora Workstation permits 1025+ by default",
)
args = parser.parse_args()
if not 1024 <= args.rdp_port <= 65535:
    parser.error("RDP port must be between 1024 and 65535")
home = pathlib.Path.home()
root = home / ".clara"
folder = root / "desktop"
folder.mkdir(mode=0o700, parents=True, exist_ok=True)
config_path = root / "shared/desktop.json"
if config_path.exists():
    raise SystemExit(
        "Desktop is already configured. Edit ~/.clara/shared/desktop.json and "
        "GNOME settings explicitly rather than rotating credentials."
    )
locked = subprocess.check_output(
    [
        "busctl",
        "--user",
        "get-property",
        "org.freedesktop.secrets",
        "/org/freedesktop/secrets/collection/login",
        "org.freedesktop.Secret.Collection",
        "Locked",
    ],
    text=True,
).strip()
if locked != "b false":
    raise SystemExit(
        "Unlock the Login keyring in Passwords and Keys before configuring desktop sharing."
    )
stamp = datetime.datetime.now(datetime.UTC).strftime("%Y%m%dT%H%M%SZ")
backup = folder / ("before-" + stamp + ".json")
schema = "org.gnome.desktop.remote-desktop.rdp"
keys = subprocess.check_output(["gsettings", "list-keys", schema], text=True).splitlines()
before = {
    key: subprocess.check_output(["gsettings", "get", schema, key], text=True).strip()
    for key in keys
}
backup.write_text(json.dumps(before, indent=2) + "\n")
backup.chmod(0o600)
key = folder / "rdp.key"
cert = folder / "rdp.crt"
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
username = "clara-desktop"
password = secrets.token_urlsafe(32)
# Never place credentials on a command line or in logs.
subprocess.run(
    ["grdctl", "rdp", "set-credentials", username],
    input=password + "\n",
    text=True,
    check=True,
    stdout=subprocess.DEVNULL,
    timeout=20,
)
for command in [
    ["set-tls-key", str(key)],
    ["set-tls-cert", str(cert)],
    ["set-port", str(args.rdp_port)],
    ["disable-port-negotiation"],
    ["disable-view-only"],
]:
    subprocess.run(["grdctl", "rdp", *command], check=True)
# A headless physical session has no primary monitor to mirror. Extend creates
# a virtual monitor in the same existing login, not a second desktop session.
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
state = bus.call_sync(
    "org.gnome.Mutter.DisplayConfig",
    "/org/gnome/Mutter/DisplayConfig",
    "org.gnome.Mutter.DisplayConfig",
    "GetCurrentState",
    None,
    None,
    Gio.DBusCallFlags.NONE,
    5000,
    None,
).unpack()
mode = "mirror-primary" if state[1] else "extend"
subprocess.run(["gsettings", "set", schema, "screen-share-mode", mode], check=True)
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
    "port": args.rdp_port,
    "guacdPort": 4822,
}
config_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
fd = os.open(config_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as output:
    json.dump(config, output, indent=2)
    output.write("\n")
subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
subprocess.run(
    ["systemctl", "--user", "enable", "--now", "clara-desktop-gateway.service"], check=True
)
subprocess.run(["grdctl", "rdp", "enable"], check=True)
subprocess.run(
    ["systemctl", "--user", "enable", "--now", "gnome-remote-desktop.service"], check=True
)
print(
    json.dumps(
        {
            "configured": True,
            "account": args.user,
            "rdp_port": args.rdp_port,
            "gateway": "127.0.0.1:4822",
            "screen_share_mode": mode,
            "prior_gnome_settings": str(backup),
        }
    )
)
