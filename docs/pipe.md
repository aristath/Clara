# Clara Pipe and Cloudflare transport

Clara Pipe carries authenticated phone synchronization, idempotent writes,
bounded RPC, live streams, notifications, and resumable/checksummed files.
The wire framing is **CLP1**. Pairing payloads are **v4**; those versions describe
different layers. The [wire specification](../packages/clara-pipe/SPEC.md) and
[shared TypeScript types](../packages/clara-pipe/src/types.ts) define the contract.
The [generated operation inventory](pipe-methods.md) lists every write/RPC name.

## Connection and trust boundary

The current Android [WebSocket connector](../apps/clara-app/system/src/main/kotlin/clara/app/system/pipe/WebSocketPipeConnector.kt)
uses OkHttp's standard public-CA TLS verification for the configured `wss://`
Cloudflare endpoint. It sends `X-Clara-User` and a Bearer credential.
The Core [Cloudflare proxy](../src/lib/server/edge/cloudflare-proxy.ts) validates
path/access user/token, then bridges binary CLP1 frames to the TLS Pipe listener
on loopback. It does not expose a direct LAN phone route.

The old `PinnedBoxTrust` helper exists, but this WebSocket connector does not
install it. The QR's box public key is retained as pairing metadata; it is not
used by this connector to verify the Cloudflare TLS certificate or a signed
server handshake. The proxy's private upstream TLS connection uses
`rejectUnauthorized: false` against loopback. This deployed path therefore
trusts Cloudflare and the local proxy; do not describe it as end-to-end encrypted
or box-certificate-pinned across Cloudflare.

The phone does prove possession of its own Ed25519 key: Core supplies a fresh
32-byte challenge in `hello.ack`, the phone signs the domain-separated challenge,
and Core verifies it before pairing/registry checks. This authenticates the
phone to Core; it does not independently authenticate Core to the phone beyond
the current endpoint transport trust.

## Configuration and pairing

The raw TLS Pipe defaults to `127.0.0.1:4100`. `pipe.enabled` defaults on; explicit
false disables it, and `pipe.port` changes its local port. These are startup
settings, so changes need an application restart.

`~/.clara/edge/cloudflare-proxy.json` configures `enabled`, public `host`, local
`port` (44444 by default), route `path` (`/api/pipe/ws`), `users`, `defaultUser`, and
`bearerToken`. The proxy binds loopback; the external Cloudflare tunnel must
forward the public route to it. Missing/invalid proxy configuration leaves QR
pairing unavailable even if the raw listener starts.

Authenticated `GET /api/pipe/qr` mints a single-use five-minute pairing token
bound to the web session's profile. The v4 payload includes box key, `wss` URL,
access user, Bearer credential, pairing token, and expiry. These are credentials:
keep QR payloads out of committed docs, logs, and shared screenshots.
The access user is the proxy entry credential; the paired Clara profile comes
from the one-time token, not from an arbitrary phone-selected user field.

The Android parser accepts the exact v4 shape. It rejects duplicate/missing
fields and malformed keys/endpoints/tokens. The current Android manifest still
advertises a v3 deep-link host; scanner/manual v4 parsing is current, but v4 OS
link dispatch should not be claimed as verified parity. This is an implementation
gap, not a reason to publish a v3 pairing code.

## Sync, writes, and files

Sync combines revisioned log cursors with checksum/versioned state snapshots.
Core is authoritative for acknowledged state; Android retains temporary caches
and unacknowledged durable work. Transcript history can be fetched on demand.
`sync.available` is a live refresh hint, not the only mechanism for correctness.

A write has a stable per-logical-operation `idemKey`; accepted receipts are
retained for 24 hours. Retrying a failed connection uses the same key, while
domain-specific revisions/identities provide additional conflict protection.
RPC covers bounded reads and immediate privacy/focus operations; it is not
universally side-effect-free. Durable mutations use the write/outbox path.

Files use stable upload IDs, acknowledged offsets, final whole-file SHA-256,
resumable downloads, and explicit cancellation. Assets and workspace files have
separate limits/ownership. The phone cannot select another device's scope through
payload fields. [Phone data architecture](android-phone-data-architecture.md)
describes provider snapshots, observations, and commands.

## Revocation and background work

`/api/pipe/devices` lists owned devices; POST `/api/pipe/devices/[id]/revoke`
revokes pairing and associated device-scoped records/commands. Android unpairing
clears credentials/local authority and queues the appropriate lifecycle cleanup.
The device registry is `shared/paired-devices.json`; see
[authentication storage and migration](authentication-storage.md).
Preserve box/phone keys through normal upgrades; do not regenerate keys as a
routine connectivity fix.

Foreground use owns the live WebSocket. Inactive Android work uses bounded
WorkManager catch-up with Android's inexact 15-minute minimum cadence and an
opportunistic leave-app job. Explicit live mode is separate. There is no FCM/LAN
fallback. See [Android setup](../apps/clara-app/README.md) and [operations](operations.md).
