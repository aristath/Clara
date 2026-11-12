# Desktop access

Open **More → Desktop → Connect** to view and control Clara's existing GNOME
desktop inside the browser. Mouse, keyboard and touch input go to that desktop.
Click the desktop before typing. **Fullscreen** expands the viewer;
**Disconnect** closes the connection without logging out or closing applications.
Leaving this page also disconnects. Connections never start automatically.

**Clipboard** lets you copy text received from the desktop, or send text to its
clipboard and then paste it in a desktop application. Browser/system clipboard
contents are not read automatically. Desktop audio is currently disabled: the installed GNOME server rejects the
audio protocol version offered by Guacamole 1.6. Microphone and drive
redirection are also disabled. The standard keyboard mapping preserves key
releases and shortcuts; use Clipboard for text that your current desktop
keyboard layout cannot produce.

## Session requirements

This uses GNOME Remote Desktop's [single-user headless mode](https://github.com/GNOME/gnome-remote-desktop/blob/main/docs/configuration.md#headless-single-user-mode).
It creates a virtual screen in the existing GNOME Wayland session, so no physical
monitor is required. Applications stay in the same desktop session between
connections. This setup is intended for an unattended desktop host.

The GNOME session must start automatically after boot. Clara's host has GDM
automatic login enabled for its desktop user, screen locking and idle timeout
disabled, and user lingering enabled. The provisioning script does not change
those host policies. Keep automatic login enabled: the headless RDP service does
not create a GNOME login session by itself.

RDP credentials use GNOME's dedicated headless credential store, independent of
the Login keyring. A locked keyring after automatic login therefore does not
prevent desktop access. Clara does not store the Linux login or keyring password.
The headless service starts with `gnome-session.target` and restarts on failure;
the gateway starts with the user manager and also restarts on failure.

## Provisioning

Run [configure-desktop.py](../scripts/configure-desktop.py) on the desktop host as
the desktop user. Unlocking the Login keyring is not required:

```sh
python3 scripts/configure-desktop.py --user user-1
```

The script creates a TLS certificate/key, a random desktop-only RDP password,
and a pinned rootless `guacd` container managed by
`clara-desktop-gateway.service`. It enables
`gnome-remote-desktop-headless.service`, disables the conflicting,
keyring-dependent `gnome-remote-desktop.service`, and writes an owner-only
`~/.clara/shared/desktop.json`. GNOME stores the headless RDP credential separately
from the Login keyring, using TPM storage when available or an owner-only
`~/.local/share/gnome-remote-desktop/credentials.ini` otherwise.

Rerunning the same command migrates an existing desktop-sharing installation or
repairs headless setup. It preserves the existing account allowlist, credentials,
port and TLS files. It refuses a different account or an explicit port change.
It does not make backup copies or require a Core restart.

The default RDP port is **1024**: Fedora Workstation normally opens TCP ports
1025–65535, so choosing the standard 3389 would expose RDP to the LAN. Check the
actual host firewall and verify that port 1024 is unreachable from another host
before using this setup. Port negotiation is disabled. If choosing another port,
explicitly block direct network access to it. `guacd` listens only on
`127.0.0.1:4822`; it must never be exposed to the network because its protocol has
no authentication. Core and the gateway must share the host network.

To disable access, stop/disable `clara-desktop-gateway.service` and
`gnome-remote-desktop-headless.service`, then run `grdctl --headless rdp disable`.
Certificate renewal requires replacing the configured certificate/key before
expiry; the provisioned certificate lasts two years.

If access fails, check `grdctl --headless status` and both user services. Do not
switch back to the regular sharing service or unlock the Login keyring as a
repair: those restore the original automatic-login dependency.

## Access and credentials

`desktop.json` contains `allowedUserIds` (explicit Clara accounts), `username`,
`password`, `hostname` (`127.0.0.1` only), `port`, and `guacdPort`. It is an
operator-managed server file, never an editable browser form or tool result.
Granting desktop access allows control of the shared operating-system account.
Missing/invalid configuration or an account absent from `allowedUserIds` denies
access. A valid Clara login cookie and matching WebSocket Origin are required.
Service API authentication cannot open a desktop WebSocket.

`GET /api/desktop` returns only `{ "available": true|false }` for the current
account. `/api/desktop/ws` is an authenticated Guacamole-protocol WebSocket.
Core owns the RDP handshake and its target. Browser-supplied hostnames, passwords
and handshake instructions cannot select another server or override credentials.
Credentials travel only over the loopback Core → guacd connection. RDP uses NLA
and TLS; its local self-signed certificate is accepted for this loopback target.
No session recordings are created.

## Implementation and verification

The [native server bridge](../packages/core/domains/desktop.go) connects directly to Apache `guacd`;
there is no separate Guacamole web login, database or Java application.
The [viewer](../apps/clara-ui/templates/components/desktop.html) uses the pinned upstream
Apache browser library bundled in the web build. Development and preview proxy
the desktop WebSocket to Core alongside the existing terminal socket.

Tests cover fragmented Unicode protocol data, bounded/invalid input, account and
Origin checks, server-owned credentials/target selection, actual browser drawing,
keyboard/clipboard input, reconnect and cleanup. A live acceptance test must also
verify GNOME RDP rendering/input, same-session access and network isolation.
For persistence, verify a real desktop frame while the Login keyring is locked,
restart the RDP service and gateway, then reconnect and verify another frame.
Confirm the headless service and gateway are enabled and the regular sharing
service is disabled. A full reboot test must be scheduled around other workloads.
