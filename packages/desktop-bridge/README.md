# Desktop bridge

A loopback-only bridge between Clara's authenticated web chat and the local
`guacd` gateway that serves the host's GNOME desktop over RDP. The bridge keeps
the proven Guacamole protocol relay from the retired Go core: it owns the
`select`/`args`/`connect` handshake, so browser-supplied hostnames, passwords
and handshake instructions can never select another server or override
credentials. Credentials travel only over the loopback bridge → `guacd`
connection; RDP uses NLA with a locally accepted self-signed certificate.

## Endpoints

The service listens on `127.0.0.1` (loopback is enforced) and requires an
`Authorization: Bearer <token>` header from the Clara proxy on every request.

- `GET /available?user=<id>` — `{"available":true|false}` for that Clara account.
- `GET /ws?user=<id>&width=&height=` — the Guacamole-protocol WebSocket.

Both endpoints read the operator-managed `desktop.json` (default
`~/.clara/shared/desktop.json`): `allowedUserIds`, `username`, `password`,
`hostname` (always `127.0.0.1`), `port` (RDP) and `guacdPort`. A missing,
invalid or non-loopback configuration denies access. After the handshake the
relay forwards only safe client operations (`sync`, `mouse`, `key`, `size`,
`clipboard`, `blob`, `end`, `ack`, `disconnect`, `nop`); anything else closes
the session with policy code 1008.

## Build and run

```sh
go build -o clara-desktop-bridge .
./clara-desktop-bridge -listen 127.0.0.1:3771 -token <proxy-token> [-config ~/.clara/shared/desktop.json]
```

The Clara application connects through its `desktop` configuration
(`bridgeUrl` and `token`) and authenticates each browser session itself; the
user id it forwards is re-validated against `allowedUserIds` here. See
`docs/desktop.md` in the main repository for the host provisioning and access
model.
