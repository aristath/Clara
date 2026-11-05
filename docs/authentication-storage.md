# Authentication storage

Operator reference for persistence and recovery. For current usage see [profiles and login](users.md).

Device-wide security state lives under `~/.clara/shared/`:

- `auth.json` contains the unchanged cookie-signing secret, per-user login attempts,
  lockouts, and their timestamps. A null secret represents explicitly migrated
  initial state; first cookie creation initializes it once.
- `paired-devices.json` contains the original device rows, including credentials,
  ownership, revocations, IDs and connection metadata. `nextId` preserves the
  allocation high-water mark, including IDs of deleted rows.
- `security.initialized` is an empty-state guard, not a credential store. Its
  presence prevents lost security files from being mistaken for a fresh install.

User profiles/PIN hashes live in `users.json`; `users.initialized` remembers that
configured profiles are expected so a lost file cannot enable the default PIN.
Existing installations create this guard after successfully reading their configured
profiles; fresh installations create it before the first profile publication.
The trusted service token remains
in `service-auth.json`. The device registry stores paired web-wrapper identities and server-only session signing secrets.

Desktop browser cookies, PIN policy and lockout behavior remain independent. Wrapper cookies last one hour and are validated against device revocation on every request. Server-only secrets stay out of device listings, QR payloads and browser JavaScript. Login attempts remain
isolated by user; devices retain their original user binding.

## Publication and recovery

The [Go authentication package](../packages/auth/README.md) owns records and domain
operations. Go Core also owns HTTP/cookies and trusted request context. Node
performs identity initialization and push cleanup through private callbacks.
Go uses shared storage to publish flushed, private
(0600) security records in real directories. Profile updates publish complete
files atomically, retaining existing permissions and authorized symlink targets.
Each record has an internal monotonically increasing `revision`. External edits
are read on the next operation; retain the record structure and revision. There
is no watcher, browser storage or persistent search index.

Each record has one canonical JSON file. Reads validate that file on every
operation. Missing or malformed existing security state rejects the affected
operation; it never regenerates credentials or silently undoes revocations.
Other security records and trusted service requests remain independent.

Failures before atomic publication leave the previous state unchanged. A failure
in the directory flush after publication leaves the visible update applied, so
revocation cleanup and login accounting can finish. A credential-free warning
reports the flush failure, and Core retains a retry to confirm durability. Reads
never modify malformed files.

The Go authentication owner retains prepared updates through IO adapter failures. Retrying the same
plan confirms a visible result rather than repeating a login failure, credential
rotation or ID allocation. Pending writes are ordered per record; healthy reads
and unrelated records remain usable. A competing external edit is preserved and
reported for repair instead of being overwritten. Prepared plans stay in Core
memory until applied; an operation interrupted before acknowledgement must not be
assumed completed after a Core process crash.

Mobile pairing tokens, challenges and browser handoffs remain temporary Core
process state. Go owns their validation, expiry and consumption; replacing the
IO adapter does not discard them. An authentication-owner restart discards them,
while already issued device cookies remain valid against the saved credentials.
Failed proofs consume challenges at the same protocol boundary as successful
proofs. A handoff is activated after its device update is applied; retrying a
retained publication cannot restore a consumed handoff. Device-cookie signing and
push-binding derivation happen in Go, without a raw device-secret getter.

A fresh installation with no security records or initialization guard creates
both records and the guard. Partial initialization must be repaired explicitly.

If `users.initialized` exists but `users.json` is missing, restore the saved profile
record, including its PIN hashes and salts. Do not remove the guard to work around
the error. Existing authentication/device records and independently authenticated
service requests are not regenerated or rewritten as part of that recovery.

Core retains the shared directory identity across native worker restarts. A
missing or replacement directory cannot become a fresh store during an outage;
restore the original shared directory to resume retained work automatically.

Remaining Node and native notification readers use the single Go owner through
`~/.clara/core.sock`. They carry opaque observations, not another store or signer.
Go restores surviving Node observations before public admission after restart,
and mirrors changed guards before acknowledging public work. Replacing an IO
worker does not replace the authentication owner or its pending publications.
Private Unix transport is independent of the supplied service credential; a
missing `service-auth.json` disables service-token access without invalidating
healthy browser/device authentication.
