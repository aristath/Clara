# Android web wrapper replacement

This branch replaces the native companion with a QR-paired shell for Core's
server-hosted web UI. Production services, tunnel configuration, personal phones,
and persisted personal data are outside the activation scope of this branch.

## Keep and simplify

- Keep Core's native web UI, HTTP APIs, authenticated WebSockets, chat streams, files,
  events, todos, general automation engine, and server-side inference.
- Keep QR scanning, expiring single-use pairing authorization, proof of possession,
  secure native device credentials, profile binding, and device revocation.
- Keep the existing Cloudflare tunnel and its loopback proxy port. Replace the
  proxy's custom binary Pipe bridge with authenticated HTTP/WebSocket forwarding.
- Keep native file chooser/download and lifecycle handling required by the web UI.
- Keep desktop web login independently of paired-device browser sessions.

## Remove by ownership

- `apps/clara-app`: native feature screens, provider integrations, local mirrors,
  queues, services, background workers, fixtures, old acceptance scripts, and
  dependencies. Replace the five-module companion with the wrapper.
- `src/lib/server/phone-*`: phone providers, commands, imported observations,
  contact/calendar linkage, Health Connect, and their storage/recovery logic.
- Model-facing phone tools, groups, permission exceptions, execution/job adapters,
  context claims, settings, shared schemas, and generated references.
- `src/lib/server/edge`: binary Pipe listener, RPC/write dispatch, file transport,
  certificate generation, and protocol compatibility. Retain minimal pairing,
  device registry, and the tunnel proxy under the new web-access contract.
- `packages/clara-pipe`, `src/lib/server/sync`, and chat cursor indexes: remove
  after eliminating consumers; preserve any independently used utility by moving
  it to its actual owner rather than keeping a transport package for that utility.
- Phone automation triggers/actions, local execution grants, phone notification
  delivery/mirroring, and phone-only user-state database schemas. Preserve Core
  time/todo/calendar/Clara-event automation and independently useful notifications.
- Old Android and Pipe documentation, fixtures, scripts, gates, and generated
  inventories. Replace them with implementation and local verification guidance.

## Authentication contract

Native pairing proves possession of a device key and redeems a short-lived
single-use QR authorization bound to a profile. Returning devices sign fresh
challenges. Authentication yields a short-lived single-use browser handoff, not
credentials exposed to page JavaScript. The browser session is tied to the device
registry so revocation and re-pairing invalidate it. Explicit logout revokes that
wrapper's identity; ordinary expiry can renew through the native key.

The remote proxy permits only authenticated wrapper requests or the narrowly
scoped authentication bootstrap. No shared tunnel credential is given to the wrapper. The QR carries only the origin
and an expiring single-use authorization. Long-lived device keys never enter page
JavaScript or navigation URLs.

## Local completion evidence

Prove the new auth state machine, profile isolation, expiry/replay/revocation,
HTTP/WebSocket forwarding, UI navigation, streaming, attachments, lifecycle and
recovery on isolated servers and a selected disposable emulator. Verify the APK
manifest/dependencies and absence of old phone capabilities. Run normal repository
commit gates and the Android build/tests/lint; report production activation as
unperformed. No push, deployment, live inference, or personal-phone installation.

## Future activation

After a separately authorized deployment, Core reads the existing
`edge/cloudflare-proxy.json` under its data directory. The existing tunnel must
continue targeting its loopback HTTP port (default `44444`); the proxy forwards
the actual website, APIs, streamed responses and WebSockets. No Cloudflare
provisioning or shared app secret is needed. Generate the new QR in the
web UI's Connect page and install the new APK when authorized. Old companion
clients and their QR protocol are unsupported.

The paired profile is fixed for that device session. To change profiles, unpair
and scan a QR generated for the desired profile. Desktop PIN login remains
available independently. A one-hour cookie renews with the Keystore key;
logout revokes the device, while Connect can revoke it remotely. Revocation
closes open proxy streams and WebSockets within one second.

Core notifications now appear as ordinary messages in the visible Notifications
conversation. General Core automation remains available without phone triggers,
phone actions or phone delivery queues. Personal records and uploaded media are
not erased by this source cleanup.

See [Android build and local acceptance](../apps/clara-app/README.md#local-acceptance)
for the disposable-emulator procedure. Production acceptance and personal-phone
verification remain unperformed until separately authorized.
