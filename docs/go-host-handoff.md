# First Go host: ownership and cutover

This is the M0.3 handoff for M1 in the [migration roadmap](go-migration-roadmap.md).
The M1 implementation follows this boundary in [packages/core](../packages/core).
It moves the public host while retaining the existing domain execution owners.

M1 input baseline: `b7504509997753d10e507f8836965ab1fcc319ba`, including the
Songya-only retirement and M0.4 predecessor checks. The [M0.2 inventory](go-migration-inventory.md) supplies the complete file census and migration
assignments. This map follows the process, trust and state boundaries affected by
the first handoff instead of repeating that census or the [API inventory](api-routes.md).
Refresh source and active release ownership before implementation. The Node bridges and TS adapters described at this historical baseline are retired by [M7.3](go-bridge-retirement-handoff.md); current ownership is native.

## Decision: move the front door, keep one execution Core

M1 makes the Go application the public listener at the existing configured
address/port. Node becomes a private loopback upstream. Keep Node in a temporary,
separately supervised legacy unit rather than having the Go proxy spawn or adopt
execution processes. A Go-host crash must not create or terminate another Core.
This is one evolving Go application, not a permanent gateway product.

| Responsibility                                                                                         | TS predecessor owner                                        | During coexistence and at M1 completion                                            |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Public HTTP listener, connection forwarding, process readiness                                         | Node `clara.service`                                        | Go `clara.service`, same public address/port; explicit forwarding to private Node  |
| HTTP route semantics, cookies, profile context, authorization, body limits, native UI/static responses | Node Hono                                                   | Same Node owner behind Go; direct Go handlers arrive with later domain/UI handoffs |
| Live channel producer, subscriptions, replay/ack and cancellation semantics                            | Node, backed by existing native owners                      | Same Node owner; Go tunnels existing HTTP streams and three WebSockets             |
| Native storage/query workers and retained observations                                                 | Node supervisor plus existing Go domain processes           | Unchanged; Go front door opens no second store-backed owner                        |
| Chat/agents, tool callbacks, resource leases, playbooks, provider execution and background supervision | Node application host plus its existing native capabilities | Unchanged; no second scheduler, dispatcher, sender or hardware owner               |
| Legacy process lifetime and restart                                                                    | Existing user unit/Podman commands                          | Temporary `clara-legacy-core.service`; one Node Core, same home/cwd/state          |
| Native UI templates/assets                                                                             | Go UI handler                                               | Integrated in Core; `/app/*` links redirect to native pages                        |

The temporary unit and proxy protocol disappear in M7, after their last real
caller is removed. They do not become another domain service or durable registry.
M2–M5 repeat the resource-specific handoff mapping before transferring writers or
effects out of legacy Core.

## TS predecessor processes and startup evidence

Inspect effective service units, not just tracked templates.

`src/server/index.ts` (retired by [native lifecycle](go-lifecycle-handoff.md)) establishes telemetry and starts
`src/server/runtime.ts` (retired by [native lifecycle](go-lifecycle-handoff.md)), which attaches Hono, body handling and
the predecessor WebSocket hosts (now retired by M5.8), then calls
`src/server/startup.ts` (retired by [native lifecycle](go-lifecycle-handoff.md)). The startup list owns exactly one instance
of push delivery, tool jobs, media cleanup, chat queue/compaction, memory recall, voice/breathing, activity/MCP, autonomy, inner voice, follow-ups,
automation/event delivery, calendar sync, SOUL, playbook queue/cleanup and mobile
access. Every one stays there in M1.

Shutdown stops admissions/supervisors before awaiting workers and integrations.
`src/server/shutdown.ts` (retired by [native lifecycle](go-lifecycle-handoff.md)) gives Core 25 seconds within the unit's
30-second stop timeout. Keep the established drain/recovery behavior; an operator
release still waits for useful live work rather than relying on that deadline.

Node's `Go bridge` owns the I/O workers,
pending calls and reconnection; `FIFO` and
`ID-framed` scripts launch the native processes.
Private LLM/media/process/audio pipes are additional entry points, not extra
domain owners to start in Go. Native LLM HTTP/retry logic already exists; M1 does
not reimplement it or move the TS chat/agent loops.

## Callers that must still reach the same application

| Caller / ingress                | Current path and evidence                                                                                                                                            | M1 requirement                                                                                                                                                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser, native UI              | [shared client](../apps/clara-ui/src/browser/client.js), [web client](../apps/clara-ui/src/client.js), [live client](../apps/clara-ui/src/live-client.js)            | Same-origin APIs and native pages; legacy `/app/*` links redirect; preserve URLs, cookies, redirects and response shapes                                                                                                           |
| Android wrapper and push links  | [MainActivity](../apps/clara-app/app/src/main/kotlin/clara/app/MainActivity.kt), [Authentication](../apps/clara-app/app/src/main/kotlin/clara/app/Authentication.kt) | Preserve paired origin, challenge/session/logout, uploads/downloads and `/app/chat?session=…`; no re-pairing                                                                                                                       |
| Cloudflare/mobile ingress       | [native mobile lifecycle/proxy](../packages/core/mobile.go)                                                                                                          | M5.7 moves the paired-device gate, origin/Host checks, revocation timer and loopback listener to Go; its upstream is the public Go port                                                                                            |
| Model/provider media retrieval  | `messages.ts`, `/api/chat/media`                                                                                                                                     | Keep `internalMediaBaseUrl` pointing to the public Go address; preserve path/user query and genuine loopback trust                                                                                                                 |
| Physical phone display          | [native display application](../packages/core/domains/display_http.go)                                                                                               | Existing loopback port-3000 chat links continue to work                                                                                                                                                                            |
| Service/automation clients      | [service authentication](../packages/core/auth.go), [eval-playbook](../scripts/eval-playbook.mjs), generated route/tool catalogs                                     | Preserve authenticated service headers and selected profile; do not infer permission merely from arrival at the proxy                                                                                                              |
| Operator CLI entries            | Native `.bin/clara-configure` and `.bin/clara-soul` commands; profile discovery stays in native auth/SOUL owners                                                     | Existing explicit commands remain operator entries; never run them as a second Go-host bootstrap/scheduler. They address the running owner; configuration may claim an offline directory only when no application/executor owns it |
| Folder playbooks/custom recipes | [native JavaScript runtime](../packages/playbook-runtime/javascript/runtime.go), bundled/copied JS helpers                                                           | Editable scripts and modules use the native engine; Go owns callbacks and the existing physical host retains VM processes across Core replacement                                                                                  |
| Development and boot            | [application launcher](../packages/core/launcher.go), [service](../systemd/clara.service), [updater](../scripts/clarabox-self-update.sh)                             | Update both public/legacy launch and process matching deliberately; preserve independent backend services. Never run the hard-reset updater as an inspection tool                                                                  |

The completed native UI is now integrated through
[the UI handler](../apps/clara-ui/handler.go) in the authenticated Go application.
It serves templates and assets from the production build and redirects existing
`/app/*` links. React and the separate prototype Core entry point are retired.
Node retains its existing execution owners; UI integration adds no schedulers,
stores or public listener. Browser checks use a test-only disposable fixture.

## Stores, effects and live resources: no M1 writer transfer

“Go owner” below means the existing domain implementation and its current host
invocation, not permission for the new front door to open another instance.
Operator/admin entries and ordinary user edits remain explicit outside callers;
they are not additional background daemons for the front door to start.

| State / resource                                             | Actual owner and callers                                                                                                                                        | Canonical or live authority retained through M1                                                                                                                                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credentials, profiles, pairing and settings                  | `packages/auth`, `packages/settings`; Core auth/users/settings adapters, HTTP/device APIs, operator config commands                                             | Existing `~/.clara/shared/{auth,users,paired-devices,settings}.json`, profile settings and native guards. Reads may initialize/recover; front door must not bootstrap or rotate them                             |
| Trusted service credential                                   | Core's `serviceAuthToken` and operator/service clients read the existing supplied file                                                                          | `shared/service-auth.json`; no application writer is added. Go may read the existing token through shared storage for the transport assertion below, never create/replace it                                     |
| Conversations, queues, jobs, follow-ups and private thoughts | `packages/conversations`; chat/tool/session routes, agent/tools, queue/autonomy/inner-voice/notification callers                                                | Profile Markdown chats, archived/worker chats, `.message-sequence`, standalone action Markdown, accepted receipts/checkpoints. Core retains source/directory observations, mutation intentions and live caches   |
| Actual chat/tool execution and leases                        | Core run registry, `job service`, `tools/jobs/executor.ts` at the pinned baseline, native conversation decisions                                                | Core callbacks, aborts, promises, per-profile executors and process-wide `resourceOwners`. A proxy/worker replacement must not free a live lease or resubmit accepted effects                                    |
| Playbooks                                                    | `packages/playbook-runtime`, Core queue/runner, manual and nested callers                                                                                       | Bundled/user definition roots, existing checksummed `playbook-runtime/` queue/run/step/output/event records and JS `.work` checkpoints; Core still performs model/tool/shell/media callbacks                     |
| Notification publication and delivery                        | Conversations/auth native owners; Core notification producers and retained-state supervisor                                                                     | Notifications chat, per-profile `push.json`, existing Firebase credential; native sender/outcomes stay single-owned, including delayed settlement and ambiguous-send retry identity                              |
| Identity, instructions, skills, files and scratchpad         | Existing identity/instructions/workspace-files owners and Core tools/editors                                                                                    | Versioned SOUL/USER Markdown, overlays, authorized workspace paths, scratchpad. Reuse current formats, permissions, symlink behavior and storage APIs                                                            |
| Events, todos, calendar, agenda, automations and cooking     | Existing Go domain owners; Core APIs/tools, sync, automation and delivery loops                                                                                 | Existing shared per-record JSON/envelopes/allocation/recovery data, user automation records and delivery receipts; model/provider callbacks and timers remain in Core                                            |
| Media/assets and cleanup                                     | Existing native media owner, Core library/generation/publication and playbook callers                                                                           | Profile asset bytes/metadata sidecars, breathing metadata, source/reference inventories and accepted outputs. Unavailable inventories are not empty cleanup snapshots                                            |
| Memory and MCP                                               | Native MCP/process owners, configured Songya MCP and query child, Core client pool/recall, explicit operator CLIs                                               | Active Songya location comes from configured `--store`/`--config`; writes reuse its existing invocation receipts. Songya is the sole long-term memory engine; preserve retained memory data                      |
| Audio, sounds, lighting, display and telemetry               | Existing audio/process/sounds/lighting/telemetry owners plus Core focus/listener/playback/device clients                                                        | Live capture/playback/animation/process ownership, existing settings/caches and external device services. No new front-door controller or hardware acquisition                                                   |
| Inference/model/GPU admission and external services          | Independent router, model, image/video, embedding, ASR/TTS, display and RDP services; Core's existing clients                                                   | Installed backend configuration and live queues stay with those services. Keep one model instance and current context/parallel-slot settings; a Core host release does not restart or reconfigure these backends |
| Terminal/desktop connections                                 | [native terminal host](../packages/core/terminal.go) with Go PTY/process runtime; [native desktop host](../packages/core/domains/desktop.go) with Guacamole TCP | M5.8 moved the connection lifecycle and close handlers into Go. PTYs retain their toolbox execution environment; disconnected PTY/RDP tunnels are not durable chat jobs                                          |
| Live subscriptions/activity/meters                           | [native live transport](../packages/core/domains/live_socket.go), native run/activity owners and retained playbook/audio facts                                  | Go owns replay positions, bounded windows, acknowledgements, visibility, heartbeat and exact-run cancellation. Playbook execution and physical audio producers retain their M4/M5 owners                         |

Detailed layouts remain in the existing storage/domain guides and native READMEs;
the active memory configuration, rather than the legacy paths in older storage
text, determines Songya's location. No data conversion, extra index, ledger or
new public domain API is needed for this first handoff.

## Trust and transport contract

### Preserve provenance without granting service authority

`src/server/app.ts` (retired by [native lifecycle](go-lifecycle-handoff.md)) resolves cookie identity first,
then an authenticated service user, then the existing fallback profile. Only a
real service token or the socket-derived marker for `/api/playbook-queue`,
`/api/memory/*`, `/api/chat/media` permits service admission. A plain loopback
reverse proxy would otherwise turn every remote caller into a local service.

M1 adds a small **legacy proxy mode**, enabled only for the private Node listener:

1. Go strips caller-supplied proxy/local-marker assertions and derives locality
   from its actual peer, not `Host`, `Forwarded` or client `X-Forwarded-For`.
2. Go sends a dedicated, authenticated transport assertion carrying that locality,
   using the already supplied service credential: `X-Clara-Proxy-Token` and
   `X-Clara-Proxy-Local: 0|1`. These are private transport fields; never inject the public service-token/user headers on behalf of a remote client.
3. Node requires a loopback upstream peer and verifies the assertion independently
   of application service authentication,
   removes proxy-only headers before dispatch, and sets the existing local marker
   only for an authenticated local assertion. In proxy mode, absent/invalid
   assertions do not gain local privilege from the upstream socket's address.
4. Cookie/service authentication and profile precedence remain the existing Node
   code. Proxy credentials alone never set `serviceAuthenticated` or select a user.
   Missing/unreadable credentials do not trigger bootstrap or fail-open behavior;
   ordinary cookie-authenticated work can continue while privileged locality waits
   for restoration. Do not log or return the transport secret.

Use shared storage for Go configuration/credential reads, preserving the existing
supported file/symlink semantics. This introduces no new credential file, identity
database, RPC platform or token-rotation owner. The proxy mode/assertion disappears
with Node; ordinary service authentication remains.

### Forward the application contract

- Declare the legacy `/api/` and `/app` families, current bootstrap/static paths
  and legacy not-found handling in source; use the route inventory for coverage,
  not a duplicate generated router. Preserve Hono method behavior (including HEAD
  for GET), original Host, Origin, method, escaped
  path/query, body bytes, cookies, multiple Set-Cookie values, redirects and status/
  error shapes. Unknown APIs keep the existing 404 behavior.
- Preserve client guards such as `X-Clara-Expected-User` and
  other feature headers when their owning UI/backend changes are integrated.
  They are not authority headers. The current mobile proxy strips all `x-clara-*`;
  the UI/mobile owner must reconcile that filter before shipping these guards
  remotely. Do not claim branch-only protections already exist on main.
- Keep Node's 50 MiB ordinary body limit, 4 KiB mobile limit and streaming attachment
  exception. Add no lower Go buffering/body or whole-response deadline that breaks
  uploads, long generation, speech or streams.
- Forward streaming HTTP incrementally and tunnel `/api/live/ws`, `/api/terminal/ws`
  and `/api/desktop/ws`; Node retains cookie-only upgrade authentication, same-host
  HTTP(S) Origin checks, 64 KiB inbound-message admission, replay and backpressure. A socket
  service-token header alone does not authenticate a WebSocket.
- Go must not convert a disconnect into an extra application cancel command.
  Close its upstream connection and preserve the existing Node handler's behavior:
  accepted chat/playbook work can continue; connection-scoped PTY/desktop resources
  close as they do now. Reconnect reuses existing run/receipt identifiers.
- Use the existing UI's `ReverseProxy.Rewrite` approach; deliberately preserve Host
  and flush promptly. Standard forwarding-header helpers are not an authorization
  mechanism. The [Go proxy contract](https://pkg.go.dev/net/http/httputil#ReverseProxy)
  documents header rewriting and streaming; verify these against the pinned build.
- Do not replay mutation requests or application commands after an ambiguous
  upstream failure, including through HTTP transport retries. Return an upstream
  error/close an already-started stream and let existing receipt-based recovery
  reconcile. Test the actual transport with a write accepted before reply loss;
  do not assume a reverse proxy automatically guarantees one attempt.

## Binding, lifecycle and rollback

Keep `runtime.server.hostname`/`port` as the public Go address and
`internalMediaBaseUrl` on that address. M2.1 replaces M1's private TCP bind with
mode-0600 `~/.clara/core.sock` and `~/.clara/legacy-core.sock` Unix sockets. Node
has no public listener or separate legacy port. Its existing entry starts the
private runtime; `--legacy-core` and `legacyProxyMode` are no longer needed.

The public port supplied to `startBackgroundServices` remains independent of
Node's private bind. The Node-owned mobile proxy forwards to the public Go
address, whose legacy upstream is the private Node socket. Private queries remain
available while Go restores opaque auth observations from Node; background
startup waits for the data-only owner observation handshake.

Temporary service arrangement:

- `clara.service`: native `.bin/core` on the host, requesting/ordering the legacy unit
  with `Wants=`/`After=`. It never spawns a second Node process or store worker.
- `clara-legacy-core.service`: the existing Node entry and its full background
  startup, private Unix listener and existing drain/restart behavior. It remains
  active when only the front door is replaced. Do not add restart/stop propagation
  that defeats that boundary; verify it with a running controlled job.
- Keep the necessary toolbox/boot/external-service dependencies. Update the
  installed ExecStart override and Node-specific pre-start/stop/post-stop matching
  in the right unit. A Go-host stop must not run the legacy Node kill command.
  Preserve unrelated embeddings/inference drop-ins and settings.

This uses ordinary [systemd dependency and ordering semantics](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)
instead of PID adoption, a new supervisor or an ownership database. Ordering is
not application readiness. Node-upstream outages must leave Go able to recover
and serve appropriate unavailable responses; do not substitute a fake healthy
response for the authenticated `/api/health` contract.

1. Build and qualify the combined Go/legacy candidate at isolated ports/data.
   Verify the private socket handshake and independent application service-token
   admission. Private IPC no longer depends on `service-auth.json`; a missing
   supplied token disables service-token access without invalidating browser auth.
   Keep the native UI preview and real execution owners untouched.
2. Obtain the release slot, respect inference/media reservations and take the
   authoritative full idle gate. Stop new public admissions and drain the current
   Node Core using its existing shutdown; wait for the actual process to exit.
3. Install/reload only the intended unit/config changes. Start the single legacy
   owner on its private address, then the Go listener on the original public port.
   Probe through Go, not an accidentally surviving old public Node listener.
4. A Go-only failure/restart drops its connections but leaves legacy jobs, guards
   and resource leases alive. The Go service manager restarts only Go; the existing
   clients reconnect through the same public URLs. Explicitly close Go-owned
   upgraded connections during shutdown; HTTP shutdown alone does not own their
   application lifetime.
5. A legacy failure uses its existing single-owner restart and canonical recovery.
   Go neither launches a replacement itself nor retries accepted commands. Missing
   records defer the affected work rather than becoming new/empty state.
6. A full application release/stop explicitly coordinates **both** units: quiesce
   the front door, drain/stop legacy, wait, then start legacy and Go in order. Update
   operations/dev/self-update commands so a changed TS build cannot remain loaded
   merely because someone restarted only Go.
7. Rollback also drains/stops both owners first, restores the intended prior
   revision's effective units and binds, then starts that revision's single owner
   set. M2.1's predecessor uses Go on the public port and Node on private TCP;
   rollback to a pre-M1 revision instead restores the single public Node process.
   Restore versioned code/config using the existing release mechanism, not user
   data or inference settings. Existing record formats/receipts remain valid;
   no automatic per-request fallback or new backup scheme is introduced.

## Ordered M1 work and acceptance

- [x] Compose the Go application entry/build with the existing UI host structure;
      preserve the shipped legacy pages until their native replacements are integrated.
- [x] Add the private Node bind/proxy mode and public-port separation, then explicit
      HTTP/stream/upgrade forwarding and authenticated request provenance.
- [x] Wire the two temporary service lifetimes and complete full-release, Go-only
      restart, legacy recovery and rollback operations; remove all duplicate launch paths.
- [x] Use M0.4's real predecessor captures with controlled providers. Compare direct
      TS and Go-fronted responses, profile/auth/cookie behavior, encoded file paths,
      uploads/body boundaries, long streams and every upgrade channel.
- [x] Prove an anonymous remote caller cannot forge local/service/profile authority;
      genuine local/internal and authenticated service callers still work. Cover paired
      mobile paths and branch guard headers when integrated.
- [x] Prove exactly one daemon Core, native writer set, scheduler, sender and resource
      lease owner across Go/legacy faults. Drop a reply after an accepted write and kill
      the front door during a controlled job: no replay or premature lease release.
- [x] Prove disconnect/reconnect semantics, including PTY/desktop cleanup, follow the
      original handlers; store outage/recovery cannot authorize an empty reset or cleanup.
- [x] Release at a safe boundary and verify the actual Go and Node processes, loaded
      revision/native bytes, authenticated health, one affected capability and served
      assets through the public address. Preserve current model/context/GPU settings.

M0.4 supplies the predecessor fixtures. M1 transfers the public listener and
connection lifecycle only; domain writers, timers, script engines and physical
callbacks retain their existing execution owner.

## M1 qualification evidence

The candidate retains the integrated `b7504509` application contracts. The same
M0.4 auth/profile capture and complete two-profile cookie/service scenario run
directly against Hono and through the real Go executable. Go race tests cover
escaped/malformed query preservation, response cookies/compression, incremental
streams, disconnect, graceful HTTP admission/drain, all three upgrade shutdowns,
legacy outage/recovery and an accepted effect with a lost response (one dispatch).

`src/server/go-host.test.ts` keeps a real native job and resource lease running
across a Go crash/restart. `go-host.e2e.ts` exercises the shipped phone-width chat
with a controlled model and real file tool, reconnect without generation replay,
and multipart workspace upload. The existing terminal, desktop and mobile browser
fixtures also use the real Go host; mobile retains pairing, logout and revocation.
Run these with the commands in [development](development.md), selecting those
files for a focused pass. They use disposable state, not installed user data.

Disposable systemd qualification on the operator workstation covers Go crash and
normal restart without replacing Node, private-owner outage/503/recovery, ordered
full restart, full stop and rollback to one prior public owner. Manual/development
launcher qualification covers independent crash recovery, rebuilds without duplicate
children and complete shutdown. These controlled process tests do not claim a
production cutover; release verification must inspect the effective installed units,
actual Go/Node processes and loaded artifacts as described above.

## M2.1 authentication/profile handoff

The M2.1 implementation composes one retained `auth.Owner` into Go Core. It owns
profile discovery/creation/updates, PIN attempts and lockouts, browser sessions,
mobile grants/proofs/handoffs, device credentials and revocation. Go resolves
service/profile precedence and authenticates HTTP and all three WebSocket
channels. Node receives the resolved context over the private socket; transport
intent alone never supplies application identity.

Node retains identity seeding, tunnel state and the remaining
chat/tool/background execution. Go Core owns notification HTTP, logout cleanup
and delivery supervision through the embedded conversation and auth owners. Explicit callbacks preserve those domain effects.
The remaining Node auth adapter and native notification client perform required
reads against Go and retain opaque observations. They neither open auth records
nor export mutation plans or signing secrets. Remove these adapters with their
last callers in the later execution/service handoffs, by M7.

The record formats and initialization guards are unchanged. Go-only restart
restores surviving Node observations before public admission, while private
queries stay available during startup. Whole-owner restart discards temporary
mobile grants; saved device cookies and revocations retain their existing scope.
See [authentication storage](authentication-storage.md) for recovery details.

The unchanged M0.4 HTTP capture now runs through the real Go/Node application.
Native HTTP tests also replay Node-captured path, Fetch body and form decoding
cases. Controlled fixtures cover identity seeding/recovery, mobile expiry and
renewal, transport loss, full auth-owner restart, and a running job/resource lease
across a Go crash. The browser restart fixture waits for both listeners and keeps
its original public port. These describe coverage; completion and exact release
proof belong in the roadmap after qualification and deployment.

## M2.1 release evidence

Runtime `686fe45881d31b9be7869eacb825ed60c8e18f8c` completed the full normal
qualification gate: 4,033 unit and 262 browser tests, with 3 and 4 existing skips,
all native module race/vet stages, root/shared types, lint, docs and production
build. The four source reviews found no further issues on the unchanged candidate.
Fixture lifecycle follow-up `527607ab` passed the same gate; module resets retain
one disposable owner, and parent pipe EOF stops it after an interrupted test.
No auth fixture process survived the full suite.

## M2.2 domain owner qualification

This handoff is complete in runtime release `27e39571ec2d7c8ce02cfa1e8cc45ab1d0853eae`.
Its behavioral predecessor is `47514cf9`.

Go Core composes the settings, identity, instructions and workspace owners. It
owns their HTTP editors, scratchpad and presence tools, configuration/path policy
and instruction rendering. Remaining Node callers use its private socket; Node
retains physical settings callbacks, weather enrichment and JavaScript value/date
representation. The four independent domain workers and replaced TS handlers,
writers and operator scripts are removed. The native configure command shares
the running settings owner or takes the same application-directory claim offline.

Public and private prepared writes use the existing opaque execution-host
checkpoint and canonical receipts. A real assembled-host test kills Go after a
combined SOUL/USER plan is retained and before publication, then verifies both
documents appear exactly once after replacement. Native checks also cover partial
publication, newer edits, multiple pending device editors, live reconciliation,
lost replies, original directory identities and interrupted transfers.

Files now excludes authentication credentials, initialization guards and storage
publication stages, including aliases. The auth owner confirmed these records
are server-only. Filename ordering uses the host ICU 78 runtime to preserve
deployed locale behavior.

The final unchanged source passed predecessor, isolation, holistic and
simplification reviews. Its Git tree is `668895ecbf98d2c11c2cfd0a714401eab23fedfe`.
The normal commit hook passed 3,996 unit tests (3 existing skips), 263 browser
tests (4 existing skips), all native race/vet checks, types, staged-file lint,
documentation and the production build.

## M2.3 agenda and cooking owner qualification

Runtime release `bc90fe6e47f7d7a40c16ad6883c3b1a1f940dacf` transfers events, todos,
calendar entry/preview/normalization and cooking application policy to Go Core. Its TS application predecessor is
`8992fa59`; committed native UI integration through `f1a3e2c2` is included.
The release is merged, pushed, built and deployed; M2.3 is checked in the roadmap.

One embedded `packages/agenda` composition serves public HTTP, remaining Node
store handles, tools, context readers, calendar synchronization, automation
scheduling and outboxes. Canonical event handles share the same cache. Native
calendar/todo packages retain their formats, redo operations and existing receipts,
including the UI's todo creation request IDs. Initial directory observations cross
the private boundary before a mutation; async callers establish them before yielding
so a later synchronous read cannot overtake preparation. Known records and original
collection identities survive replacement through the existing opaque host state.
Unavailable storage is not a fresh installation or an authoritative empty result.

Node retains tool schema registration, physical callbacks and held outcomes,
calendar provider/MCP calls, synchronization timers, subscriptions and execution
resource leases until M3/M5. Those callers use the same native stores. Automation
todo creation reconciles its existing run metadata in Go rather than adding a
receipt database. No second writer, fallback or effect-replay layer is introduced.

Core shares Epicure's immutable models, owns configured byte/concurrency limits
and passes cancellation to queries. Calendar calculations retain their separate
process because upstream recurrence iteration cannot always be interrupted inside
the library; Go supervises cancellation for both pure and combined queries.
Eight TS route modules, the TS tool bodies, Node calculation/model supervisors,
and unused agenda/Epicure command hosts are removed. The optional cooking QA client
now calls the running local Core.

Pinned tool captures
and HTTP captures
exercise 29 tool operations and 25 HTTP requests through the native application.
Only generated recurrence-series IDs and live admission timestamps are normalized.
Existing native numerical, recurrence, storage and predecessor fixtures remain.
Fault checks replace the actual disposable Core with SIGKILL, retain Node callback
outcomes, settle an accepted calendar provider write once, restore unavailable
stores/records, and cancel actual calculation processes and active cooking queries.
Slow cooking response publication still occupies its configured admission slot.

Full shutdown starts Go first and drains Node before stopping its stores. Node
rejects new application requests while keeping its private effect listener alive
until settlement finishes. Real launcher TERM/terminal-INT checks and a real
Unix-socket drain test cover this ordering, an accepted native write and callbacks.
The service graph also verifies with disposable external-service dependencies.

Fresh browser qualification exposed fixtures calling domain CLIs already removed
by M2.2. Those checks now use `core-test-owner --library` for native validation and
disposable instruction/workspace files. Generic todo bridge/browser fixtures use
`test-todos`. Both commands are built only by `core:test-build`; installed stores
and settings writes are rejected by the library fixture. No application worker
was restored to make tests pass.

A terminal fixture waits for its actual resize frame before inspecting PTY
size and retains the row-growth assertion. The updated unit starts Go first and
keeps its stores available through legacy shutdowns. Calendar provider execution
and reconnection remain Node-owned until M5.

## M2.4 conversation owner qualification

Go Core embeds the single conversation owner for application projections and
storage. Native HTTP and remaining execution-host callers share its privacy,
read state, mutation preparation, canonical writer and recovery observations.
The conversation executable, ten replaced TS route modules and duplicated
clear/replace/delete orchestration are removed. Conversations retain one Markdown
file and the existing allocator, IDs, receipts and revisions; search remains
lexical. Model/tool execution, live handles, timers, leases and subscriptions
remain with Node until their M3–M5 handoffs.

Recovery proofs include actual Core loss before and after public publication,
current unlock grants, damaged or missing storage, stale read receipts, newer
queued input and accepted outcomes across history edits. Clear cancellation stays
bound to its original run/jobs, and late completion settles without restoring a
removed reply. Native deletion blocks new admissions while accepted work settles.
An actual browser failure exposed read acknowledgement racing prepared publication;
prepared content observations now permit receipt-only changes while rejecting
changed transcripts, metadata and other accepted state. Five acknowledgement
interleavings and five real-change guards pass native race checks. Browser
fixtures use the real Core owner; provider/model effects are controlled.

## M2.6 notification application ownership

Implementation `2c0dfafc` moves public notification configuration, registration,
status/removal, browser logout cleanup and delivery supervision into Go Core.
The existing conversations sender and shared auth owner remain authoritative.
Canonical Notifications Markdown, `push.json`, bindings, cursors and provider
retry identities are unchanged. Browser and Android clients retain their URLs,
request/response shapes and authorization behavior.

The conversation checkpoint now carries pending accepted outcomes, auth/storage
observations and the requested sender lifetime. Go replacement quiesces delivery
without changing that lifetime; an execution-host stop remains stopped until
explicit startup. During shutdown, accepted outcomes continue reaching the
surviving host while local settlement repairs storage. Unavailable storage never
becomes an empty registry. One profile waiting for repair does not block healthy
profiles. Ambiguous provider outcomes retain the existing retry identity rather
than claiming exactly-once provider delivery.

Replaced TS push routes/facades, its polling supervisor, the logout effect, native
global runtime registry and self-auth socket client are removed. Node retains
only data-only start/stop announcements, opaque checkpoint retention and actual
producer/live-activity effects required by later execution migrations. No new
persisted formats, compatibility paths or configuration sources were added.

Qualification includes 16 actual TS HTTP
captures, authenticated browser/Android profile and binding cases, real sender
process loss with a retained accepted outcome, registry/source loss, idempotent
settlement and independent host/Go lifetimes. Providers are controlled; tests
send no real user notifications.

For a full application release, notification delivery can first be quiesced
through the private Go owner while Node's observation listener is still alive:
POST `/_clara/domains` over `~/.clara/core.sock` with owner provenance and body
`{"domain":"notification-runtime","command":"stop"}`. Require
`value.result.done: true` before proceeding. A timeout or recovery reply means
keep Go and Node alive until accepted sends settle and their checkpoints are
mirrored. An empty pending checkpoint alone does not prove there is no in-flight
provider request. Do not send this stop for a Go-only restart; Go shutdown
preserves the requested sender lifetime so its replacement resumes delivery.

## M2.5 media and diagnostics ownership

Go Core composes one media owner for the public asset/library/attachment APIs,
remaining tool/application callers, streamed uploads and codec publication. There
is no standalone media writer or telemetry worker. Catalogue queries remain live
while uploads or codecs run; same-ID publications serialize independently.

The existing Node execution host retains codec admission and child cleanup,
generation/playbooks, speech, preset editing/playback, backend cleanup effects and
the cleanup timer until M3–M5. Accepted MCP image bytes also remain in this
host while MIME preparation and publication recover, using one stable asset ID. Its adapters carry data, native observations and
accepted results. They never fall back to an independent store or replay a codec
when its outcome is unknown.

Media directory identities reach the surviving host before bytes can publish.
Opened original directories anchor byte and metadata staging, publication,
unlink and cleanup across pathname moves. Metadata reads and deletion receipts
use the same original-directory guards. Public reads and codec inputs keep their
authorized byte files open; existing byte-file symlinks remain supported.
Recovery checks retained bytes incrementally, appends only matching uncommitted
prefixes, preserves accepted metadata edits and waits for original storage to be
restored. Public metadata writes hand off their original-directory observations
before mutation as well. Shared conversation reference reads also synchronize the native push
sender's source guard. User, shared and pending-playbook references retain the
existing cleanup policy without another reference database.

Deletion uses the existing canonical intent. Each confirmed backend cleanup is
acknowledged by removing its target from that intent; a failed acknowledgement
retains the accepted outcome in the execution host while local settlement retries.
Other healthy intents remain runnable. The deployment idle check must account for
these retained promises and actual codec children before replacing Node.
Media uploads, codec calls and retained produced-asset publication appear in the
execution host's existing active-operation observations. The private native media
`activity` query reports active Go media HTTP requests, including uploads and
streams. Both counts must be idle before a full application cutover.

Telemetry has one native sampler and sample-aligned activity projection. The
retained execution host supplies its current activity fact. Diagnostics assembles
native settings, LLM metadata and disk reads with actual MCP/audio/playbook facts
from their current owners. The committed Songya contract exposes only recall's
`enabled` setting; retired local recall limits are not restored by diagnostics.

Captured predecessor HTTP contracts cover 46 media requests; diagnostics captures
were refreshed against committed `3ddfb065`, including disabled recall. Native
application tests cover authentication/profile isolation, upload limits, ranges,
trusted temporal reads, speech streaming and cancellation. Mixed-runtime tests
exercise actual public upload normalization through Node codec admission back into
the shared Go catalogue, process loss, retained-prefix recovery and accepted
backend cleanup through damaged or unavailable local receipts. Multipart transfer
encoding and UTF-16 filename boundary tests retain the predecessor contracts.

Native fixtures also start real owners and process workers, so unit file workers
are capped at available CPUs, up to eight. This preserves the original deadlines
and assertions of the affected login, run and 100-step fixtures.

## M3.2 context ownership and qualification

Go Core owns context gathering, editable-template rendering, canonical source
assembly, compact views, selection/rebudgeting, Songya recall, working-note/reader
projection and retained attachment materialization. It composes the existing
conversation, settings, identity, instructions, agenda, workspace and media owners.
Planning performs no media or workspace I/O. Chat documents and their embedded
notes/derived records retain their canonical formats and single-file layout.

The retained execution host supplies current model/tool facts, selected MCP
handles and the existing physical/provider callbacks. It carries Go-authored
note/recall recovery state with each run and restores JavaScript source-object
identity. Model loops, tool registry, execution leases, live publication and
background scheduling retain their separately tracked milestone boundaries.
Context retries never dispatch a fallback TypeScript implementation.

The comparison baseline is `455c8269705a871e1c926d217adc81c42a682eba`.
Core replays all 792 captured planning/materialization cases and references;
126 word-boundary fixtures retain the deployed ICU `Intl.Segmenter` behavior.
Native integration checks cover canonical-source selection, configured compact
windows, request/new-thought protection, recipe changes, source immutability,
evicted media, visibility and unsupported/missing image errors. Actual owner
replacement during a provider outage retains eligible recalled prose and rejects
it after a source edit. Working-note recovery preserves unrelated metadata.

## M3.4 execution owner qualification

Go Core composes one `conversations.JobHost` for tool admission, dispatch,
registrations, waits, supervision, resource leases, cancellation, drain and
canonical result handoff. All callers use that owner. The Node executor,
per-profile executor maps, override closures and supervision timers are removed.
Remaining finite playbook and device adapters retain physical handles and raw
outcomes until publication is acknowledged; they do not schedule tool jobs.

The comparison baseline is `2e024f781b863d8a42a1160cffb1cd24fb961c27`.
The registry dependency is `eedf565d3b3efd7f3824c6914bcb9feb4d52f4cd`;
the combined candidate also includes the committed UI changes through `b436fa16`.
Actual Core-loss checks cover accepted writes, selected model and MCP identity,
immediate child receipts, raw result replay, cancellation and publication repair.
Nested JavaScript playbooks use the same native child admission and leases.
Canonical records and one-file-per-chat storage remain unchanged.

M3.4 is complete. Broader live state, saved-result handoffs and scheduling remain
M3.5–M3.7; JavaScript execution and device hosts retain their M4/M5 boundaries.
