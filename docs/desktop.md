# Desktop access

Open **Desktop** in the chat header to view and control Clara's existing GNOME
desktop inside the browser. Mouse, keyboard and touch input go to that desktop.
Click the desktop before typing. **Fullscreen** expands the viewer;
**Disconnect** closes the connection without logging out or closing
applications. Leaving this page also disconnects. Connections never start
automatically; the header link appears only for accounts the desktop is
configured for.

**Clipboard** lets you copy text received from the desktop, or send text to
its clipboard and then paste it in a desktop application. Browser/system
clipboard contents are not read automatically. Desktop audio is currently
disabled: the installed GNOME server rejects the audio protocol version
offered by Guacamole 1.6. Microphone and drive redirection are also disabled.
The standard keyboard mapping preserves key releases and shortcuts; use
Clipboard for text that your current desktop keyboard layout cannot produce.

## Architecture

The browser speaks the Guacamole protocol over the same authenticated origin
as the chat: `GET /api/desktop` reports availability for the signed-in
account, and `/api/desktop/ws` is the session WebSocket. The Node application
authenticates each session (login cookie and matching WebSocket Origin), then
proxies the session to the loopback **desktop bridge**
(`packages/desktop-bridge`, a small Go service) using the `desktop` section of
Clara's configuration:

```json
"desktop": { "bridgeUrl": "http://127.0.0.1:3771", "token": "…" }
```

The bridge owns the `guacd` handshake and its RDP credentials. It listens on
`127.0.0.1` only, requires the proxy bearer token, re-validates the forwarded
account against `allowedUserIds`, and accepts only safe client operations
after the handshake. Browser-supplied hostnames, passwords and handshake
instructions cannot select another server or override credentials. A login
lost mid-session closes the desktop view like the chat socket. The pinned
upstream Apache browser client (`guacamole-1.6.0.min.js`) is loaded locally
only when Desktop is opened.

## Session requirements

This uses GNOME Remote Desktop's [single-user headless
mode](https://github.com/GNOME/gnome-remote-desktop/blob/main/docs/configuration.md#headless-single-user-mode).
It creates a virtual screen in the existing GNOME Wayland session, so no
physical monitor is required. Applications stay in the same desktop session
between connections. This setup is intended for an unattended desktop host.

The GNOME session must start automatically after boot. Clara's host has GDM
automatic login enabled for its desktop user, screen locking and idle timeout
disabled, and user lingering enabled. The provisioning script does not change
those host policies. Keep automatic login enabled: the headless RDP service
does not create a GNOME login session by itself.

RDP credentials use GNOME's dedicated headless credential store, independent
of the Login keyring. A locked keyring after automatic login therefore does
not prevent desktop access. Clara does not store the Linux login or keyring
password. The headless service starts with `gnome-session.target` and restarts
on failure; the gateway starts with the user manager and also restarts on
failure.

## Provisioning

Run [configure-desktop.py](../scripts/configure-desktop.py) on the desktop host
as the desktop user:

```sh
python3 scripts/configure-desktop.py --user user-1
```

The script creates a TLS certificate/key, a random desktop-only RDP password,
and a pinned rootless `guacd` container managed by
`clara-desktop-gateway.service`. It enables
`gnome-remote-desktop-headless.service`, disables the conflicting,
keyring-dependent `gnome-remote-desktop.service`, and writes an owner-only
`~/.clara/shared/desktop.json`. GNOME stores the headless RDP credential
separately from the Login keyring, using TPM storage when available or an
owner-only `~/.local/share/gnome-remote-desktop/credentials.ini` otherwise.

Rerunning the same command migrates an existing desktop-sharing installation
or repairs headless setup. It preserves the existing account allowlist,
credentials, port and TLS files. It refuses a different account or an explicit
port change. It does not make backup copies or require a Core restart.

The default RDP port is **1024**: Fedora Workstation normally opens TCP ports
1025–65535, so choosing the standard 3389 would expose RDP to the LAN. Check
the actual host firewall and verify that port 1024 is unreachable from another
host before using this setup. Port negotiation is disabled. If choosing another
port, explicitly block direct network access to it. `guacd` listens only on
`127.0.0.1:4822`; it must never be exposed to the network because its protocol
has no authentication. The bridge and the gateway must share the host network.

## Bridge deployment

Build and start the bridge beside the application:

```sh
cd packages/desktop-bridge && go build -o ~/.local/bin/clara-desktop-bridge .
install -D -m600 <(printf 'DESKTOP_BRIDGE_TOKEN=%s\n' "$(openssl rand -hex 32)") ~/.clara/desktop/bridge-token
cp deployment/clara-desktop-bridge.service ~/.config/systemd/user/ && systemctl --user daemon-reload
systemctl --user enable --now clara-desktop-bridge.service
```

The same token goes into the `desktop.token` field of Clara's configuration.
`bridgeUrl` defaults to the loopback address above; the bridge refuses any
non-loopback listen address.

## Access and credentials

`desktop.json` contains `allowedUserIds` (explicit Clara accounts), `username`,
`password`, `hostname` (`127.0.0.1` only), `port`, and `guacdPort`. It is an
operator-managed server file, never an editable browser form or tool result.
Granting desktop access allows control of the shared operating-system account.
Missing/invalid configuration or an account absent from `allowedUserIds` denies
access. A valid Clara login cookie and matching WebSocket Origin are required.
Credentials travel only over the loopback bridge → `guacd` connection. RDP uses
NLA and TLS; its local self-signed certificate is accepted for this loopback
target. No session recordings are created.

To disable access, stop/disable `clara-desktop-bridge.service`,
`clara-desktop-gateway.service` and `gnome-remote-desktop-headless.service`,
then run `grdctl --headless rdp disable`. Certificate renewal requires
replacing the configured certificate/key before expiry; the provisioned
certificate lasts two years.

If access fails, check `grdctl --headless status`, the bridge journal and both
user services. Do not switch back to the regular sharing service or unlock the
Login keyring as a repair: those restore the original automatic-login
dependency.

## Implementation and verification

The [bridge](../packages/desktop-bridge) connects directly to Apache `guacd`;
there is no separate Guacamole web login, database or Java application. Tests
cover fragmented Unicode protocol data, bounded/invalid input, account and
token checks, server-owned credentials/target selection, handshake override
rejection and stalled-gateway release on both sides (`go test`), plus the
proxy contract and the browser flow: availability gating, no auto-connect,
bidirectional clipboard, and disconnect on leaving
(`node --test test/desktop.test.js test/desktop-browser.test.js`). A live
acceptance test must also verify GNOME RDP rendering/input, same-session
access and network isolation. For persistence, verify a real desktop frame
while the Login keyring is locked, restart the RDP service, gateway and
bridge, then reconnect and verify another frame.
