# Clara Pipe Protocol — v1

The wire contract for the Clara↔phone pipe. This document plus the reviewed
vectors in `vectors/` are the complete cross-language contract: the TypeScript
box edge and the Kotlin app are independent implementations that must both
pass the same vectors. Change this spec only by explicit decision, then
regenerate vectors with `scripts/regen-vectors.mjs` and review the diff.

The CLP1 framing is frozen. New frame types and methods may be added
compatibly; removing or changing existing wire semantics requires CLP2.

## 1. Purpose

One bidirectional, resumable, idempotent, checksummed channel carrying sync
deltas, idempotent writes, live run streams, liveness events, and lazy file
fetches. The deployed Android path runs over public-CA TLS to a single
Cloudflare WebSocket endpoint, then a trusted local proxy to the TLS box edge.
See §11 and the [transport guide](../../docs/pipe.md) for the actual trust boundary.

## 2. Invariants (what never changes)

1. Box device identity — Ed25519 keypair, born at first boot, stored in the
   `~/.clara/edge/identity.key.pem`; its private key is not transmitted.
2. Phone device identity — born at pairing, stored device-encrypted on the
   phone.
3. Replicated data uses the declared log or state contract, with cursors,
   revisions and checksums. Mutable state and corrected messages are not
   append-only content; deletion travels through the corresponding tombstone
   or replacement snapshot.

Connection endpoints are configuration, distinct from CLP1 framing and the
phone-key possession proof. Current Cloudflare connections rely on endpoint
TLS/proxy trust; they do not prove the server's saved box key by signature.

## 3. Framing

```
+--------+--------+--------+--------+--------+--------+--------+--------+
| "C"    | "L"    | "P"    | "1"    | len (big-endian uint32)              |
+--------+--------+--------+--------+--------+--------+--------+--------+
| payload (UTF-8 JSON object, `len` bytes)                                    |
+---------------------------------------------------------------------------+
```

- Magic bytes 0-3: `0x43 0x4C 0x50 0x31` (`"CLP1"`). The version is carried in
  the magic; an incompatible protocol becomes `CLP2` and is rejected at the
  magic check.
- Bytes 4-7: payload length, big-endian uint32.
- Payload: one JSON object, UTF-8. Every object has:
  - `t`: frame type (string, §4).
  - `seq`: sender-direction sequence number — safe integer, monotonically
    increasing per endpoint, starting at 1.
  - `req` (responses only): the `seq` of the request this frame answers.
- Max payload: **16 MiB** (`MAX_FRAME_PAYLOAD`). A declared length above the
  cap is a fatal protocol error.
- Receiving a bad magic, an oversized length, invalid UTF-8, non-object JSON,
  or a frame missing `t`/`seq` is **fatal**: drop the connection (a corrupted
  byte stream cannot be resynchronized).
- Frames must be reassembled across arbitrary TCP segmentation; the sender
  must not assume frame boundaries align with packets.

## 4. Frame types

| `t`               | dir       | reply                                             | notes                                                                                                                                     |
| ----------------- | --------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `hello`           | both      | `hello.ack` / `hello.reject`                      | first app frame; carries `role` (`box`/`phone`) and `client {name, version}`                                                              |
| `auth`            | phone→box | `auth.ack` / `auth.reject`                        | right after `hello`; `{phonePubkey, signature, pairingToken?, label?}` — every path proves key possession; QR pairing adds `pairingToken` |
| `sync.req`        | app→box   | `sync.res`                                        | cursor-based changelog pull (§6)                                                                                                          |
| `write`           | app→box   | `write.ack`                                       | idempotent op dispatch (§7)                                                                                                               |
| `rpc.req`         | app→box   | `rpc.res`                                         | authenticated bounded requests (§7.1)                                                                                                     |
| `stream.sub`      | app→box   | `stream.chunk`\* / `stream.end` / `stream.reject` | subscribe to a run's live event stream; `*` repeated                                                                                      |
| `event.push`      | box→app   | —                                                 | live-only liveness (activity, run status, edge ready); never required for correctness                                                     |
| `file.get`        | app→box   | `file.chunk`\* / `file.reject`                    | resumable workspace/asset fetch, base64 chunks ≤ 256 KiB, final chunk carries whole-file `fileSha256`                                     |
| `file.cancel`     | app→box   | —                                                 | stops an in-flight `file.get` selected by `targetReq`; used when the local consumer is cancelled                                          |
| `file.put`        | app→box   | `file.put.ack` / `file.put.reject`                | starts or resumes a hash-addressed workspace/asset upload; ack returns the durable `nextOffset`                                           |
| `file.put.chunk`  | app→box   | `file.put.ack` / `file.put.reject`                | one base64 chunk at the exact acknowledged offset; final chunk verifies and atomically publishes                                          |
| `file.put.cancel` | app→box   | `file.put.ack`                                    | removes an incomplete staged upload                                                                                                       |
| `ping` / `pong`   | both      | each other                                        | liveness                                                                                                                                  |
| `bye`             | both      | —                                                 | polite close                                                                                                                              |

`auth.ack` carries `{deviceId, user}`. `write.ack` carries
`{ok, ref?, error?, retryable?}` — `retryable` means "retry the same
`idemKey` after a backoff".

### Handshake order

```
phone                                        box
  ├── hello {role:"phone"} ──────────────────▶
  │◀────── hello.ack {authChallenge} ─────────┤
  ├── auth {phonePubkey, signature, ...} ─────▶
  │◀────────────────────────── auth.ack ──────┤   (or auth.reject {reason})
  ├── sync.req ...                        ───▶   ...
```

The phone sends `hello` first; the box replies with `hello.ack` and then waits for `auth`. Any other frame
before `auth.ack` is a protocol error (close).

## 5. Canonical JSON + checksums

Two implementations must produce byte-identical canonical JSON. Rules:

- Objects: keys sorted by UTF-8 byte order; no whitespace.
- Strings: literal UTF-8; only RFC 8259 required escapes — `\"`, `\\`, and
  control chars U+0000–U+001F (`\b \f \n \r \t` short forms, others `\u00XX`).
  Non-ASCII is NOT `\u`-escaped.
- Numbers: **safe integers only**, minimal decimal form, `-0` → `0`.
  (v1 changelog ROWS contain no other numbers — §6.)
- `true` / `false` / `null` literals; arrays preserve order.

**Loose canonical (JSON-column contents only):** `canonicalJsonLoose` is the
same rule set EXCEPT numbers — non-safe-integer numbers serialize as their JSON
number literal (the JSON.stringify form: `0.35`, `1e+21`, `1e-7`) instead of
throwing. It exists because JSON columns (message content, todo/event
metadata, `at`, `recurrence`, `tags`, `dependencies`) hold arbitrary user/LLM
JSON that may contain floats; those values are canonicalized INTO row strings
(§6) before the strict form ever sees the rows. Safe integers serialize
identically in both forms, so integer data hashes the same. Vectors:
`vectors/canonical-loose.json`. Cross-language note: Kotlin must match JSON
number-literal formatting for doubles — a mismatch fails a checksum, which
fails safe by re-requesting from the last-good cursor (never silent corruption).

Check digests: `sha256` over the UTF-8 bytes of the canonical form, hex
lowercase. **Batch checksums and state versions use the LOOSE digest**
(`canonicalSha256HexLoose`): identical to the strict digest on integer data,
but it tolerates the floats that live in settings projections (e.g.
`memoryContext.minScore`) and any future non-integer state value. Row-level
data still travels strict-safe (JSON columns and REAL fields are canonicalized
into strings — §6). The vectors in `vectors/canonical.json` (strict) and
`vectors/canonical-loose.json` (loose) pin both the canonical string and its
digest — every implementation must reproduce them.

## 6. Sync (cursor-based changelog)

Two entity classes:

**Log class** — rows addressed by an append cursor: `messages`, `runs`.
Rows can also be updated in place (assistant content and run lifecycle state),
so each log entity carries a **revision cursor**:

```json
{ "id": 421, "del": 7, "upd": 19 }
```

`id` is the maximum append ID synced, `del` the maximum tombstone sequence,
and `upd` the maximum update sequence. The numbers above are illustrative.

- `added`: new rows beyond `cursor.id` plus current snapshots of rows revised
  after `cursor.upd`, capped by the batch cap. Consumers MUST upsert these rows;
  a revised row can therefore appear in `added` more than once. Older clients
  may omit `upd`; the server treats that as zero.

**Row canonicalization:** DB JSON columns are stored as text but travel as
their **loose-canonical string** (parsed + `canonicalJsonLoose`), so
whitespace/key-order drift in the DB never changes versions or checksums, and
floats inside user/LLM JSON (`0.35`) are representable (§5 loose). REAL row
fields (e.g. `todo_items.sort_order`) travel as decimal strings for the same
reason — the strict canonical form never sees a non-integer number in a row.

- `deleted`: ids from the append-only **tombstone records** (Core stores chat revisions/deletions in
  `chats/.sync/` and records a tombstone whenever it deletes a log row) with `seq > cursor.del`. Tombstones are reported in full (unbounded);
  the `del` cursor makes each tombstone reported exactly once.
- The committed cursor is `{id: <last append id, or max existing append id when
the whole range is covered>, del: <max reported tombstone seq>, upd: <max
reported update seq>}`. When the
  batch cap truncates a response, `id` advances only to the last row actually
  included and `upd` only to the last revision included; continuation resumes
  exactly there.
- Deleting a tombstoned row the client never synced is a client no-op
  (harmless).

**State class** — small mutable tables: `sessions`, `todos`, `events`,
`identity`, `settings`, `status`, `notifications`, `phoneCommands`,
`deviceCommands`, `deviceCalendars`, `calendarLinks`, `contextPreferences`,
`contextPlaces`, `automationRules`, `automationRuns`, `assets`.
Core retains an empty `contextSummaries` state response to clear cached state in
older clients. Current clients do not request it or render summary boundaries.
Current row projections are implemented by
[collectStateRows](../../src/lib/server/sync/changelog.ts).

- Version = `sha256` over canonical JSON of the rows sorted by their `id`
  field (strings).
- The client echoes its version in `cursors[entity]`; the box includes the
  full `snapshot` only when its version differs, otherwise the delta carries
  `{version}` alone.
- `settings` is a **redacted projection**: user preferences plus a
  non-secret device subset. API keys, MCP tokens, and other secrets NEVER
  appear in any frame.

### Request / response

```jsonc
// sync.req (`batchCap` is optional; the box validates and clamps it)
{ "t": "sync.req", "seq": 12, "batchCap": 100, "cursors": {
    "messages": { "id": 421, "del": 7 },
    "runs":     { "id": 98,  "del": 0 },
    "todos":    "3f9a…",            // state: version hash (hex)
    "sessions": null                // null/absent = baseline
} }

// sync.res
{ "t": "sync.res", "seq": 13, "req": 12,
  "batchSha256": "…",               // sha256(canonicalJson(entities))
  "truncated": false,
  "entities": {
    "messages": { "kind": "log",
                  "added": [ {…row…} ], "deleted": [421],
                  "cursor": { "id": 422, "del": 7 } },
    "runs":     { "kind": "log", "added": [], "deleted": [],
                  "cursor": { "id": 98, "del": 0 } },
    "todos":    { "kind": "state", "version": "8be1…",
                  "snapshot": [ {…row…} ] }
  } }
```

Semantics the client enforces:

- **Batch cap**: 500 `added` rows total per response (log entities). A
  truncated response advances cursors only past what it reported; the client
  re-requests with the returned cursors until `truncated` is false.
- **Checksum**: the client recomputes `sha256(canonicalJson(entities))` and
  rejects the response on mismatch — cursors advance only on a verified
  response. A mismatch means re-request from the last good cursors.
- **Idempotent replay**: re-sending the same old cursors may replay the same
  changes. Applying them must be idempotent. Echoing fully caught-up cursors
  returns no changes until new data arrives.
- **Baseline**: absent/`null` cursor → full baseline (all rows + snapshots).
- Healthy requested entities return their current cursor/version. If an
  authoritative snapshot is temporarily unavailable, Core may omit that entity
  rather than replace a phone's last good state with a false empty snapshot.
  The client retains its previous state/cursor and retries on a later sync.

Row shapes (v1):

- `messages`: `{id, session_id, role, content, created_at}` — `content` is
  the structured content JSON **as a string** (opaque to the pipe).
- `runs`: `{rowid, id, status, created_at, …}` (chat run records).
- `todos`: `{id, title, description, done, priority, due_at, tags, sort_order, dependencies, …}`.
- `events`: `{id, title, description, at, all_day, duration, recurrence, metadata, …}`.
- `sessions`: `{id, name, agent_id?, created_at, updated_at, archived_at?}`.
- `identity`: latest identity rows (`{key, version, content, updated_at}`) —
  the current soul, never the version history.
- `status`: `{…device/app status…}`.
- `assets`: metadata only `{id, storage_key, filename, mime_type, size_bytes, sha256, width, height, source, created_at}` —
  bytes travel via `file.get`.
- `notifications`: device-specific, unacknowledged native alerts. A phone posts
  each row locally, then sends the idempotent `notification.ack` write. An
  acknowledgement removes the row only from that device's snapshot; another
  paired phone retains its own copy until it acknowledges it. Rows expire after
  seven days so an abandoned device cannot grow Core state without bound.
- `contextPreferences` and `contextPlaces`: device-specific context authority
  and named-place configuration. Location observations are retained Core
  history and queried through tools rather than mirrored back to the phone.
- `automationRules` and `automationRuns`: current rule definitions and retained
  execution/audit history. Global Core rules are visible to every authenticated
  phone for the paired user; a device-bound rule or run is visible only to that
  exact authenticated device. Neither entity is returned without device
  identity. Rows expose `scope` as `global` or `device`; cryptographic device
  keys remain inside Core and are never mirrored into application data.

## 7. Writes (idempotent op dispatch)

```jsonc
{ "t": "write", "seq": 21, "op": "todo.create", "payload": { "text": "call the bank" }, "idemKey": "3f0c9a7e-…" } // UUIDv4, app-generated, per logical write
```

- `idemKey`: the box stores accepted keys for **24 h** and replays the
  original `write.ack` on duplicate keys (crash/retry safety). The app must
  reuse the same `idemKey` when retrying a write it is unsure about.

### 7.2 File downloads

`file.get` is authenticated and selects either a user-scoped asset or a path
inside the shared `@/` workspace:

```jsonc
{ "t": "file.get", "seq": 30, "source": "asset", "assetId": "…", "offset": 0 }
{ "t": "file.get", "seq": 31, "source": "workspace", "path": "notes/map.png", "offset": 65536 }
```

Every `file.chunk` echoes the request sequence in `req` and carries the exact
byte `offset` of its decoded base64 data. The first chunk carries `filename`,
`mimeType`, and `sizeBytes`. The terminal chunk may have empty `data`; it sets
`final: true` and repeats that metadata plus `fileSha256`, the SHA-256 of the
entire file (including bytes before a resume offset). A client must write to a
temporary file, require contiguous offsets, verify the complete size and hash,
then publish it atomically. Any `file.reject` invalidates the partial attempt.
If its consumer is cancelled, the client sends `file.cancel {targetReq}` so the
box immediately closes that request's read stream instead of transmitting the
rest of a file nobody is consuming.

Uploads use a client-generated UUID `uploadId`. `file.put` declares `source`,
`path` (workspace only), `filename`, `mimeType`, `sizeBytes`, the SHA-256 of
the input bytes, and `overwrite`. The box durably stages incomplete bytes for
24 hours and replies with `nextOffset`, allowing a reconnect to resume the same
upload ID. Each `file.put.chunk` must begin at that exact offset and is acked
before the next is sent. A final chunk is accepted only when size and SHA-256
match; publication into Files or Artifacts is atomic and the complete ack is
idempotently replayed. `file.put.cancel` removes only incomplete staging.

A workspace upload may set `transcribeAudio: true` only for an `audio/*`
payload. Core transcribes the checksum-verified private staging file on the box
with the configured speech model and publishes it into Files only after that
succeeds. The final ack returns `transcript`, `language`, `durationMs`,
`transcriptionModel`, and `transcriptionStatus`. The verified upload ID remains
resumable and idempotent across transcription failures; no audio is sent to a
cloud service. An authenticated `file.put.cancel` is handled immediately while
a final chunk is being transcribed: it aborts inference and then removes the
incomplete staging record.

`transcriptionProfile` is valid only with `transcribeAudio: true`. It is
`voice_note` by default (at most 30 minutes and 64 MiB), or `meeting` for
visible long-form recordings (at most six hours and 256 MiB). Meeting audio is
processed in bounded local chunks; the final acknowledgement also returns
ordered `{startMs, endMs, text}` transcript `segments`. The profile is part of
the upload's idempotent identity, so a retry cannot silently change how the
verified bytes are interpreted.

- `write.ack`: `{ok: true, ref?}` on success (`ref` = created resource, e.g.
  `{messageId, sessionId}`); `{ok: false, error, retryable?}` on failure.
- **ops** are enumerated by `PIPE_WRITE_OPS` in `src/types.ts`. Chat,
  sessions, todos, calendar, profile, identity, skills, settings, status,
  workspace files, memory, and device management mutations use this idempotent path. Privacy actions use the explicit §7.1
  exception. The write-key window is 24 hours; domain-level identifiers may
  provide additional deduplication, rather than an unlimited exactly-once guarantee.
- Contact synchronization uses `phone.contact.configure`, a bounded initial
  `scan.begin`/`batch`/`scan.finish` flow, incremental `phone.contact.changes`,
  and device-scoped purge. Core owns approved payloads and opaque contact UUIDs;
  provider IDs stay on Android. Enabled synchronization plus read/write grants
  permits device-bound provider create/edit/delete commands, with fingerprint
  conflict checks and attributable deltas. See [contacts](../../docs/android-contacts.md).
- The complete [generated operation inventory](../../docs/pipe-methods.md)
  covers other allowlisted writes/RPC; payload schemas and current dispatch are
  owned by [edge handlers](../../src/lib/server/edge).
- Consented Android notification capture uses two authenticated, device-scoped
  ops. `phone.notification.upsert` carries a stable UUID `id`, `lifecycle`
  (`posted`, `updated`, or `ranking`), package/app/channel/category metadata,
  bounded visible notification content, `postedAt`, and `observedAt`.
  `phone.notification.remove` carries that `id`, `removedAt`, Android's numeric
  removal `reason`, and an optional `reasonName`. The box retains current state
  plus lifecycle history; it never accepts Android action handles such as
  `PendingIntent` or `RemoteInput` over the pipe.
- `phone.notification.configure` sets the authenticated device's bounded
  retention period and immediately prunes expired inactive history.
  `phone.notification.purge` irreversibly deletes that device's captured
  notification history after an explicit local user decision. Revoking a
  device also deletes its notification history, lifecycle events, pending
  notification commands, and retention preference.
- Assistant-requested notification actions are delivered only to the same
  authenticated device in the `phoneCommands` state entity. Every command is
  short-lived and `pending_confirmation`; Android must obtain an explicit local
  approval before resolving the current platform action handle. It reports the
  terminal `executed`, `denied`, `expired`, or `failed` state with the
  device-scoped `phone.notification.command.result` write op.
- Consented location and device context uses authenticated, device-scoped
  writes. `phone.context.configure` records the phone's location mode
  (`off`, `on_demand`, or `background`), approximate or precise authority,
  activity/device-state switches, an explicit allowlist of hashed Bluetooth
  identities, sampling interval, and retention. Core rejects observations
  outside this stored authority. `phone.context.observe` carries a bounded
  batch of stable UUID observations with schema version, observed time,
  provenance, sensitivity, and a typed `location`, `geofence`, `activity`, or
  `device_state` payload. Reusing an UUID with different content is rejected.
- `phone.context.place.upsert` and `phone.context.place.remove` manage named
  places for the authenticated phone. `phone.context.purge` deletes an
  explicitly selected category or all retained context; turning collection
  off does not silently delete history. Device revocation deletes its context,
  named places, and preferences. Current preferences and named places return
  as the device-scoped `contextPreferences` and `contextPlaces` state entities.
- `automation.event.batch` uploads one to 100 immutable phone observations.
  The v1 batch requires stable event UUIDs, occurrence and observation times,
  bounded retention, typed phone event kinds, untrusted payload data, and
  optional automation lineage. Core rejects non-phone trigger kinds and any
  extra authority-bearing fields, namespaces IDs by authenticated device,
  injects device identity plus source/sensitivity/deletion policy, and enqueues
  the entire batch transactionally before acknowledging it. Identical retries
  are duplicates; reusing an event ID with different content rejects the batch.
- Authenticated phones manage rules through `automation.rule.create`,
  `automation.rule.update`, `automation.rule.archive`, and
  `automation.rule.restore`. Creation requires an explicit `scope` of `global`
  or `device`; updates may change it. The client never submits a device key or
  audit actor: Core binds device-scoped rules and `created_by` to the
  authenticated pairing. Phone triggers and phone-command actions cannot be
  global. Updates, archive, and restore require `expected_revision`, and a
  stale edit fails instead of overwriting a newer one. A phone cannot discover
  or mutate another phone's device-scoped rule.

  ```jsonc
  // Client-generated id permits a stable optimistic row while offline.
  { "op": "automation.rule.create", "payload": {
    "id": "uuid", "name": "Pause media when driving", "scope": "device",
    "trigger": { "kind": "activity", "transition": "enter", "activities": ["driving"] },
    "action": { "kind": "phone_command", "request": { "kind": "media_control", "action": "pause" } },
    "authority": "execution", "enabled": true, "cooldown_ms": 60000, "retention_days": 90
  }}
  { "op": "automation.rule.update", "payload": {
    "id": "uuid", "expected_revision": 3, "enabled": false
  }}
  { "op": "automation.rule.archive", "payload": { "id": "uuid", "expected_revision": 4 } }
  { "op": "automation.rule.restore", "payload": { "id": "uuid", "expected_revision": 5 } }
  ```

  Create accepts only the fields shown above (`id`, `enabled`, cooldown, and
  retention are optional); update accepts the same mutable fields plus required
  `id` and `expected_revision`, with `scope` optional. Archive and restore
  accept only those two required fields.

- `automation.run.approve`, `automation.run.deny`, and
  `automation.run.cancel` decide a retained open run. Core records the
  authenticated phone in the audit actor, allows global runs or runs bound to
  that exact device, and applies the same immutable action snapshot and
  authority checks as the web UI. Approval is not a bypass for Android's
  biometric command policy.

  ```jsonc
  { "op": "automation.run.approve", "payload": { "id": "run-uuid" } }
  { "op": "automation.run.deny", "payload": { "id": "run-uuid" } }
  { "op": "automation.run.cancel", "payload": { "id": "run-uuid" } }
  ```

- Safe offline execution has one explicit owner per rule revision.
  `automation.local.claim` asks Core to delegate an eligible, device-scoped,
  execution-authority rule to the authenticated phone. Core revalidates the
  normalized trigger and immutable action, returns a UUID grant plus a digest,
  mirrors that grant in the rule's `local_execution` field, and stops evaluating
  or scheduling only that exact revision. A revision change immediately returns
  ownership to Core until Android claims the new definition.
  `automation.local.release` revokes the matching grant. `automation.local.run`
  reports a terminal local execution with stable run and trigger-event IDs,
  times, trigger payload, result, and error. For phone-observed triggers the
  trigger ID is the same source UUID used by `automation.event.batch`; Core
  applies the same authenticated-device namespace so the local report and
  uploaded observation deduplicate. Scheduled IDs use Core's deterministic
  time, todo-due, or calendar-start format. Core validates the report against the
  immutable grant snapshot, stores the original rule revision and action for
  audit, and accepts idempotent retries. A historical result completed while
  the phone was offline remains auditable after the rule changes; a result
  completed after explicit grant revocation is rejected.

  ```jsonc
  { "op": "automation.local.claim", "payload": { "id": "rule-uuid", "expected_revision": 6 } }
  { "op": "automation.local.release", "payload": { "id": "rule-uuid", "grant_id": "grant-uuid" } }
  { "op": "automation.local.run", "payload": {
      "grant_id": "grant-uuid", "run_id": "run-uuid", "rule_id": "rule-uuid",
      "rule_revision": 6, "trigger_event_id": "stable-event-id", "trigger_kind": "charging",
      "occurred_at": 1787900000000, "trigger_payload": { "state": "connected" },
      "started_at": 1787900000010, "completed_at": 1787900000040,
      "status": "executed", "result": { "notificationId": 42 }
    } }
  ```

- Assistant requests for one current location and for navigation are delivered
  in the same durable `deviceCommands` state entity as other phone handoffs.
  A `location_current` command is `pending_execution` with policy
  `preauthorized`: Android may satisfy it only when its local location mode and
  precision already allow the request. It first publishes the stable location
  observation, then reports `executed` with that observation UUID through
  `phone.device.command.result`; Core rejects a result that does not reference
  a location observation owned by the same phone. A `navigation_prepare`
  command remains `pending_confirmation` with policy `always`; it contains only
  a bounded plain query or validated coordinates, never an arbitrary URI.
- Every `deviceCommands` row includes its pending status and optional originating
  automation run. Core records the first and most recent delivery offer plus an
  attempt count; Android sends `phone.device.command.ack` as soon as the command
  is durably received, before local confirmation or execution. Receipt is not a
  terminal result. Queueing, first offer, receipt, execution, denial, failure,
  expiry, and Core cancellation are retained in the command audit history.
  Cancelled commands immediately disappear from the pending snapshot and a late
  Android result cannot revive them.
- A phone command created from a governed automation carries the immutable
  automation run ID. After execution authority or a per-run approval has been
  satisfied, ordinary commands are `preauthorized`; commands whose policy
  requires biometric review remain biometric. The automation run stays
  `pending_execution` until Android reports a terminal command result. Core
  settles both records transactionally, and periodically reconciles expiry or
  device-revocation cancellation so no run remains pending indefinitely.
- The box maps ops into the core's existing endpoints (bridge); ops the box
  doesn't implement return `ok:false, error:"unsupported-op"` (non-retryable).
- Auth: writes are scoped to the authenticated device's user.

### 7.1 Bounded RPC

Large or transient data that does not belong in the offline mirror uses a
bounded authenticated request:

```jsonc
{ "t": "rpc.req", "seq": 22, "method": "memory.list", "params": { "limit": 50 } }
{ "t": "rpc.res", "seq": 41, "req": 22, "ok": true, "result": { "items": [] } }
```

The allowlisted methods are enumerated by `PIPE_RPC_METHODS` in `src/types.ts`.
Most are reads. Privacy actions (`sessions.private`, `sessions.public`,
`sessions.unlock`, `sessions.lock`) return immediate results here so plaintext
passwords never enter the durable phone outbox. `audio.voiceFocus` also updates
the foreground host-listening lease. These are explicit exceptions; other
durable mutations use §7. Unknown methods, invalid parameters, and oversized
results return `{ok:false,error}`.
`sessions.messages` returns newest-first pages in chronological display order
for one authenticated user's session. Android uses it to materialize a selected
conversation immediately while the complete durable message log continues its
normal bounded catch-up.

Health Connect state uses the idempotent `phone.health.configure`,
`phone.health.batch`, and `phone.health.purge` writes. Batches carry stable
Health Connect record identifiers, source attribution, typed values, upserts,
and type-qualified deletions. Core accepts only record types approved by the
device's current per-type read scope and deduplicates a batch independently of
the 24-hour Pipe write-key window. Core-to-phone `health_write` commands contain one fully
validated canonical record, always require Android biometric confirmation, and
return the created Health Connect record identifier before the ordinary change
feed mirrors that Clara-origin record back to Core.

## 8. Streaming

`stream.sub {sessionId, runId, afterEventIndex?}` attaches the app to the exact run returned by
`chat.send`. `runId` may be omitted only for legacy/recovery callers, in which
case the box selects the active or most recently completed run for the session. The box
tails the core's structured stream and re-emits it frame-by-frame:

- `stream.chunk {sessionId, runId, assistantMessageId, eventIndex, event}` —
  `event` has the same shape the core's structured chat stream emits (text
  deltas, tool calls/results, steer splits, …). `assistantMessageId` identifies
  the exact row owning that event. `eventIndex` is the stable zero-based
  position within the run; replaying a subscription reuses the same positions
  so clients can restore chronology and discard duplicates. Steer split events
  flow as-is and subsequent chunks carry the new row id.
- `stream.end {sessionId, runId, assistantMessageId, status}` — terminal:
  `done | error | interrupted | cancelled`.
- `stream.reject {sessionId, runId?, reason}` — no matching run / unauthorized.
- Resubscribing without a cursor replays from the run's root anchor. Supplying
  `afterEventIndex` resumes strictly after that event. Multiple subscribers
  (web + app) and multiple runs on one app connection are supported.

## 9. Vectors (the executable spec)

`vectors/manifest.json` lists the frozen vector files:

- `canonical.json` — canonical-JSON + sha256 pins (unicode, escapes, ints,
  nesting, a realistic message row).
- `frames.json` — frame bytes (hex) → parsed frames / fatal errors, including
  split-delivery chunking.
- `sync.json` — store fixtures + cursor steps → expected deltas, with the
  **canonical string and batchSha256 pinned byte-for-byte**.

The TS suite runs them in `src/vectors.test.ts`. The Kotlin app's CI must run
the same files through its implementation. Regenerating:
`node packages/clara-pipe/scripts/regen-vectors.mjs` (deliberate, reviewed).

## 10. Limits

DHT utility limits below belong to retained legacy discovery code. Current
Android Cloudflare pairing does not announce or consume DHT records.

| quantity                         | limit                              |
| -------------------------------- | ---------------------------------- |
| frame payload                    | 16 MiB                             |
| sync batch cap (added rows)      | 500                                |
| file chunk                       | 256 KiB (base64 in the frame)      |
| file download                    | 512 MiB                            |
| concurrent downloads/connection  | 2                                  |
| workspace upload                 | 512 MiB                            |
| asset upload                     | 32 MiB                             |
| upload staging retention         | 24 h                               |
| idemKey retention (box)          | 24 h                               |
| DHT record TTL / announce        | 120 s / 60 s (+ on address change) |
| DHT record age tolerance (phone) | 10 min (clock drift)               |

## 11. Security

- Transport: the current Android `WebSocketPipeConnector` uses OkHttp's standard
  public-CA verification for the configured Cloudflare `wss://` endpoint.
  Cloudflare terminates TLS. The local proxy authenticates access user/bearer
  credentials and bridges frames to the loopback TLS listener with upstream
  `rejectUnauthorized: false`. It is a trusted transport intermediary.
  The older identity-CA/P-256 leaf machinery and `PinnedBoxTrust` helper remain
  in source but are not installed by this WebSocket connector. The QR's box
  public key is saved metadata, not a TLS trust anchor or signed server proof
  on this path. Do not claim box-to-phone end-to-end encryption or box-key
  pinning across Cloudflare. [Transport implementation](../../docs/pipe.md#connection-and-trust-boundary).
- Phone possession: `hello.ack` carries a fresh random 32-byte base64url
  `authChallenge`. The phone signs the UTF-8 bytes of
  `clara-pipe-auth-v1\n<challenge>\n<phonePubkey>` with its Ed25519 device
  private key and sends the base64 signature in `auth`. The box verifies this
  before registry or pairing-token checks. The challenge is unique to the
  connection, so copied public keys and replayed auth frames cannot
  authenticate.
- Pairing binds the device to a user. Two paths: **QR pairing** (preferred,
  §11.1) via a one-time token minted for the web session's user, or legacy PIN
  proof. The box keeps a paired-device registry (labels, last-seen endpoint,
  revocation). Revoking a device removes its pairing token; its
  next `auth` is rejected.
- A paired phone key is a credential (same trust class as the PIN): losing
  the phone ⇒ revoke from the web Connect screen.
- Settings snapshots exclude API keys, MCP tokens, and other provider secrets
  (§6 redaction). Explicit auth/private-session credentials are sensitive
  request data; privacy passwords bypass the durable phone outbox. File fetches
  are verified by the sha256 from synced metadata.

### 11.1 QR pairing (M4 addition)

The web Connect screen (reachable only by an authenticated web session)
renders a QR encoding:

```
clara-pipe://v4?pk=<box pub, base64>&url=<wss URL>&user=<access user>&bearer=<bearer token>&token=<one-time>&exp=<epoch ms>
```

Query values are URL-encoded (base64's `+ / =`). The phone parses it, retains
`pk` as pairing metadata, dials the Cloudflare WebSocket endpoint in
`url`, sends `X-Clara-User` and `Authorization: Bearer <bearer>`, and then
sends `auth {phonePubkey, signature, pairingToken}`. The box consumes the
token (single-use, 5-minute TTL, in-memory) and pairs the device to the user
the web session minted it for. No PIN, no manual entry: scanning is the whole
interaction.

The server-side Cloudflare proxy accepts only the configured access users and
bearer token before forwarding to Clara's loopback pipe. The Android app accepts
only the v4 QR shape and dials the configured `wss://` endpoint. Server trust
comes from public TLS plus the trusted proxy, not from `pk` on this path.
The UI manifest still registers a v3 deep-link host while the parser accepts v4;
QR scanning and OS-dispatched pairing links therefore have different current coverage.

Threat model: the QR is only shown on an already-authenticated screen; a
photographed QR is a time-boxed (5 min) single-use pair to the owner's own
account — same trust class as reading the owner's PIN off their screen.
