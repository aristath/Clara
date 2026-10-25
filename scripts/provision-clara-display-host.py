import base64
import json
import os
import pathlib
import secrets
import select
import shlex
import socket
import subprocess
import sys
import tempfile
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

payload = json.load(sys.stdin)
user = payload["user"]
phone = payload["phone"]
password = payload["password"]
ssh = [
    "ssh",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "UserKnownHostsFile=" + str(pathlib.Path.home() / ".ssh/known_hosts"),
    "-o",
    "NumberOfPasswordPrompts=1",
]


def call(command, data=None, root=False):
    if root:
        import pexpect

        child = pexpect.spawn(
            ssh[0],
            [*ssh[1:], "-tt", user + "@" + phone, "doas /bin/sh -c " + shlex.quote(command)],
            encoding="utf-8",
            timeout=180,
        )
        prompts = 0
        while True:
            status = child.expect([r"(?i)password[^:\r\n]*:", pexpect.EOF, pexpect.TIMEOUT])
            sys.stdout.write(child.before)
            sys.stdout.flush()
            if status == 0:
                prompts += 1
                if password is None or prompts > 2:
                    child.close(force=True)
                    raise RuntimeError("Phone authentication failed")
                child.sendline(password)
            elif status == 1:
                child.close()
                if child.exitstatus:
                    raise RuntimeError("Phone administration failed")
                return
            else:
                child.close(force=True)
                raise RuntimeError("Phone operation timed out")
    args = [*ssh, user + "@" + phone, command]
    if password is None:
        subprocess.run(args, input=data, check=True)
        return
    r, w = os.pipe()
    os.write(w, (password + "\n").encode())
    os.close(w)
    try:
        subprocess.run(["sshpass", "-d", str(r), *args], input=data, pass_fds=(r,), check=True)
    finally:
        os.close(r)


class Proxy(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_CONNECT(self):
        host, port = self.path.rsplit(":", 1)
        with socket.create_connection((host, int(port)), timeout=20) as remote:
            self.send_response(200)
            self.end_headers()
            while True:
                ready, _, _ = select.select([self.connection, remote], [], [], 60)
                if not ready:
                    return
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    (remote if source is self.connection else self.connection).sendall(data)

    def do_GET(self):
        try:
            with urllib.request.urlopen(self.path, timeout=60) as response:
                self.send_response(response.status)
                for key, value in response.headers.items():
                    if key.lower() not in ["connection", "transfer-encoding"]:
                        self.send_header(key, value)
                self.send_header("Connection", "close")
                self.end_headers()
                while data := response.read(65536):
                    self.wfile.write(data)
        except Exception:
            self.send_error(502)


if payload["packages"]:
    proxy = ThreadingHTTPServer((payload["core_usb"], 0), Proxy)
    thread = threading.Thread(target=proxy.serve_forever, daemon=True)
    thread.start()
    try:
        url = "http://" + payload["core_usb"] + ":" + str(proxy.server_port)
        call(
            "http_proxy="
            + url
            + " https_proxy="
            + url
            + " apk --no-interactive add --no-cache py3-cairo py3-evdev "
            "gst-plugins-good-gtk grim sound-theme-freedesktop",
            root=True,
        )
    finally:
        proxy.shutdown()
        proxy.server_close()
# Keep one live configuration only, preserving an existing dedicated token.
config_path = pathlib.Path.home() / ".clara/shared/phone-display.json"
if config_path.exists():
    config = json.loads(config_path.read_text())
else:
    config = {"token": secrets.token_urlsafe(32)}
config.update(url="http://" + phone + ":8789")
config_path.parent.mkdir(parents=True, exist_ok=True)
fd, name = tempfile.mkstemp(prefix=".phone-display-", dir=config_path.parent)
with os.fdopen(fd, "w") as stream:
    json.dump(config, stream)
os.replace(name, config_path)
call(
    "umask 077; mkdir -p ~/.local/share/clara-display "
    "~/.config/clara-display ~/.config/systemd/user"
)
archive = base64.b64decode(payload["archive"])
call("tar -x -C ~/.local/share/clara-display", archive)
call(
    "umask 077; cat > ~/.config/clara-display/device.json",
    json.dumps(
        {
            "token": config["token"],
            "listen": phone,
            "core_url": "http://" + payload["core_usb"] + ":3000",
        }
    ).encode(),
)
call("cat > ~/.config/systemd/user/clara-display.service", base64.b64decode(payload["service"]))
rules = base64.b64decode(payload["rules"])
call("umask 077; cat > ~/.local/share/clara-display/99-clara-display.rules", rules)
call(
    "cp /home/" + user + "/.local/share/clara-display/99-clara-display.rules "
    "/etc/udev/rules.d/99-clara-display.rules; "
    "chgrp video /sys/class/backlight/backlight/brightness "
    "/sys/class/leds/white:indicator/brightness; "
    "chmod g+w /sys/class/backlight/backlight/brightness "
    "/sys/class/leds/white:indicator/brightness; "
    "udevadm control --reload-rules; loginctl unlock-sessions",
    root=True,
)
call(
    'if [ "$(gsettings writable org.gnome.desktop.session idle-delay)" = true ]; '
    "then gsettings set org.gnome.desktop.session idle-delay 0; fi; "
    'if [ "$(gsettings writable org.gnome.desktop.screensaver lock-enabled)" = true ]; '
    "then gsettings set org.gnome.desktop.screensaver lock-enabled false; fi; "
    "systemctl --user daemon-reload; systemctl --user enable --now clara-display.service; "
    "systemctl --user restart clara-display.service; "
    "systemctl --user is-active clara-display.service"
)
print(
    json.dumps(
        {
            "installed": True,
            "phone": phone,
            "service": "clara-display.service",
            "backup_copies_created": 0,
        }
    )
)
