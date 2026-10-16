# Phone contact storage and migration

Operator reference for persistence and one-time conversion of older stores.
For model and user operations see [phone contacts](android-contacts.md).
Normal contact lookups do not require running these conversion commands.

Core contact state lives in each user's `phone-contacts/` directory. Android's
provider and local database remain unchanged. Existing Core contact SQL tables
remain untouched backups; phone commands and Pipe write receipts retain their
SQLite owners.

## Records and publication

A safely hashed device directory contains its preferences, current address-book
head, independently addressable scans and batch receipts, and address-book
generations. Each contact has small `meta.json` search data and a `body.json`
containing its exact provider payload, including photos. Records are sharded by
ID hash. People and contact/person links remain user-scoped independent records.
Logical IDs, provider fingerprints, timestamps and original JSON strings remain
unchanged. The derived search metadata is rebuildable and does not include photos.

A scan writes into its own generation. The old address book stays visible until
all batch indexes, contact counts and staged payloads verify. A small book count
also detects missing contact directories without opening photo payloads. Completion switches the head to the
finished generation, updates scan/preferences state, removes links for absent
contacts, and retires the old book. Retained contacts keep their person links.
Empty completed snapshots remove the previous contacts normally. Incremental
updates keep the existing expected-provider-fingerprint conflict checks.

Each contact's publication timestamp is either its own preserved timestamp or
the generation's completion timestamp. This avoids rewriting all contact payloads
just to publish a scan. Search ranks metadata first and opens payloads for returned
results; direct contact lookup opens that contact, rather than every photo.

Disabling collection retains the published snapshot. An enabled reduction of
permitted fields removes revoked provider fields and their search text. Changing
consent abandons incomplete scans. Explicit purge removes that device's snapshots,
staging, scans, settings and links, while preserving user-owned person records.
Re-enabling a field does not restore values removed earlier.

## Recovery and ownership

The supported deployment is one Core writer for a data root in the same Linux
PID namespace. A writer record carries PID and process-start identity; another
live writer is rejected and a dead owner is reclaimed. Stores resolve the correct
explicit/current user. There is no browser storage or SQL contact fallback.

Checksummed primary and `.bak` copies use the shared atomic-write helpers. Small,
short-lived redo operations retain the previous readable values until all writes
commit. A durable committed phase precedes retiring old generation files. Thus a
failed pointer save preserves the old visible book, and a failed old-book cleanup
leaves the new complete book usable. Restart recovers pending work. Temporary
save failures retry after three seconds, retaining the original operation/result.
A busy device does not prevent another device from committing unrelated changes.

Unreadable copies are recovered from valid copies and damaged bytes are retained
for diagnosis. Privacy deletion also retires damaged copies in the affected record
or obsolete generation. Missing inventories/metadata are errors rather than empty
address books. Unknown recovery identities block unsafe writes until restored;
other user stores continue independently.

Contact Pipe writes save the file changes and original acknowledgement together.
The existing SQL write receipt is then saved or repaired from that proof. A retry
never redoes a committed finish or delta merely because the SQL acknowledgement
failed. Concurrent duplicate writes return the same original result. File receipt
retention follows the existing 24-hour write-key lifetime. Historical SQL pending
receipts without file proof remain uncertain and retryable rather than guessed.

Revocation saves a contact cleanup intent before revoking the device registry
entry. Recovery retries cleanup only after the registry proves revocation. Core
shutdown drains accepted contact writes; pending scans themselves can remain open
for the phone to resume after reconnecting. No phone command is submitted by
contact file recovery.

## Migration

Use installed dependencies and the deployment-supported Node runtime:

```sh
node scripts/migrate-phone-contacts.mjs --root /path/to/clara-data --dry-run
node scripts/migrate-phone-contacts.mjs --root /path/to/clara-data
node scripts/migrate-phone-contacts.mjs --root /path/to/clara-data --verify
```

All real user directories are discovered, including retained/internal users.
SQLite, WAL and SHM are copied privately with stable source signatures before
SQLite opens the private copy. Originals are never opened or changed by migration.
All seven contact-domain tables are preserved: preferences, scans, batches,
staging, published contacts, people and links. No retention pruning happens.
Incomplete schemas, orphan relationships, identity mismatches and unexpectedly
missing sources are reported rather than silently discarded. Retained staging
for a closed scan is preserved and reported without publishing it.

Every destination is preflighted before publishing any user. Matching interrupted
publication can resume; conflicting or newer files are protected. Completion is
published only after both copies verify. `--verify` checks the initial migration;
it is not a command to overwrite or validate an already changed runtime store
against its now-stale SQLite source.

## Cutover and rollback

Rehearse on a consistent production backup on the workstation. Preserve the
source DB/WAL/SHM, migration reports, any destination data, deployed revision/build,
web assets and effective service configuration. A temporary service condition must
prevent boot auto-deployment from starting the new Core before migration.

Wait for active chats, jobs, playbooks and actual automation execution to finish.
Do not interrupt Clara or wait for long-lived approvals and incomplete phone scans
to disappear. Stop Core and relevant writers, capture the final source hashes
**after shutdown**, build the pushed revision, migrate, verify, and compare original
file hashes before restart. Keep original SQL tables and all backups intact.

Remove the temporary deployment hold and restart. Perform one focused read-only
verification of revision, health, current contact files, affected read/sync
contracts and served application assets. Use offline fixtures for mutation,
provider, command and recovery tests. Normal phone activity may update unrelated
SQLite tables after startup; compare legacy contact rows rather than requiring
permanent whole-database byte equality.

Before new file-backed writes, rollback can restore the preserved build/revision
and service configuration while retaining the destination for diagnosis. After new
file-backed writes, SQLite is stale: stop writers and reconcile new contacts,
consent, person links and import outcomes before restoring old authority. Never
replace newer files with an old SQL snapshot automatically.
