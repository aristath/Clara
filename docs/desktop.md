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

This uses the active GNOME Wayland session, rather than logging into another
session. When a monitor is attached, setup selects primary-screen mirroring.
With no monitors attached, it selects GNOME’s virtual-screen mode in the same
login session, so RDP works on a headless box. Change `screen-share-mode` back to
`mirror-primary` in GNOME settings if a physical monitor is later attached and
you want to share it instead. The desktop must be logged in and unlocked.
GNOME closes desktop-sharing connections when its screen locks. After an
automatic login, the Login keyring may also need unlocking in Passwords and Keys
so GNOME can read its saved RDP credentials. Clara does not store the Linux login
or keyring password, unlock the screen, or alter locking settings.

## Provisioning

Run [configure-desktop.py](../scripts/configure-desktop.py) on the desktop host as
the logged-in desktop user, after unlocking the Login keyring:

```sh
python3 scripts/configure-desktop.py --user user-1
```

The script creates a TLS certificate/key, a random desktop-only RDP password,
and a pinned rootless `guacd` container managed by
`clara-desktop-gateway.service`. It enables GNOME desktop sharing with input,
backs up the previous GNOME settings under `~/.clara/desktop/`, and writes an
owner-only `~/.clara/shared/desktop.json`. It refuses to overwrite an existing
configuration. The GNOME login keyring stores its copy of the RDP credential.

The default RDP port is **1024**: Fedora Workstation normally opens TCP ports
1025–65535, so choosing the standard 3389 would expose RDP to the LAN. Check the
actual host firewall and verify that port 1024 is unreachable from another host
before using this setup. Port negotiation is disabled. If choosing another port,
explicitly block direct network access to it. `guacd` listens only on
`127.0.0.1:4822`; it must never be exposed to the network because its protocol has
no authentication. Core and the gateway must share the host network.

To disable access, stop/disable `clara-desktop-gateway.service` and run
`grdctl rdp disable`. To restore earlier GNOME settings, use the saved key/value
pairs with `gsettings set org.gnome.desktop.remote-desktop.rdp KEY VALUE`.
Certificate renewal requires replacing the configured certificate/key before
expiry; the provisioned certificate lasts two years.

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

The [server bridge](../src/server/desktop.ts) connects directly to Apache `guacd`;
there is no separate Guacamole web login, database or Java application.
The [viewer](../apps/clara-web/src/routes/Desktop.tsx) uses the pinned upstream
Apache browser library bundled in the web build. Development and preview proxy
the desktop WebSocket to Core alongside the existing terminal socket.

Tests cover fragmented Unicode protocol data, bounded/invalid input, account and
Origin checks, server-owned credentials/target selection, actual browser drawing,
keyboard/clipboard input, reconnect and cleanup. A live acceptance test must also
verify GNOME RDP rendering/input, same-session access and network isolation.
