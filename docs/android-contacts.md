# Android contacts and relationships

Android contacts extend Clara's people and relationship knowledge. They do not
replace Clara's person records, and two Android records are never treated as
the same person merely because a mutable name looks similar.

## Consent and collection scope

Contact access starts off. The user chooses either selected contacts or the
full address book and independently enables names, phone numbers, email
addresses, organizations and job titles, birthdays, photos, and relationship
labels.

For a one-person task, Clara prefers Android's delegated contact picker. The
picker can grant access to one opaque provider URI without broad
`READ_CONTACTS` permission. Under that narrow grant Clara retains only the
basic identity Android makes available; phone numbers, email, organization,
birthday, photo, and relationship fields require the corresponding broad
permission and field consent.

Full-address-book collection reads only the MIME rows required by the selected
fields. Complete scans are staged and atomically replace the previous device
snapshot only after every bounded batch arrives. Interrupted, incomplete,
conflicting, duplicate, revoked, or out-of-order scans cannot expose a partial
address book as current state.

Core owns approved contact payloads. The phone retains private provider lookup
URIs, hashed provider identities, timestamps, selection flags, and display labels
needed for reconciliation, plus pending upload deltas. Provider identifiers do
not enter the Pipe; Core uses stable opaque UUIDs. After an initial bounded
snapshot, synchronization sends incremental field-scoped upserts and removals
through the authenticated Cloudflare Pipe. Contact observation
does not open a direct network connection or use LAN or clearnet fallback.

## People, relationships, and resolution

Core searches only contacts shared by the authenticated paired device. Natural
references can match approved names, exact phone or email endpoints,
organizations, user-supplied aliases, and relationships such as mother or
mechanic. A unique result is returned only when the evidence is unambiguous;
otherwise Clara returns candidates and asks the user rather than guessing.

The user may explicitly link one or more chosen Android contact records to one
Clara person and add a relationship, aliases, or notes. The link records the
device-scoped contact identity and does not edit or merge Android contacts.
People with the same name, recycled numbers, shared household endpoints, or
records on different phones remain distinct until the user identifies them.

Duplicate detection proposes records only when approved exact phone or email
endpoints overlap. It returns candidates and evidence; it never silently merges
contacts or assumes equal names identify one person.

## Provider create, edit, and delete

Contact mutations are device-bound server commands. With synchronization enabled
and `READ_CONTACTS` plus `WRITE_CONTACTS` granted, Android applies a validated
command through ContactsProvider without a native editor or routine confirmation,
then returns the resulting provider delta to Core. Routine synchronization does
not create prompts, toasts, or notifications. This is distinct from reviewed
calling/messaging actions.

[PhoneContactWriter](../apps/clara-app/system/src/main/kotlin/clara/app/system/contacts/PhoneContactWriter.kt)
requires the expected provider fingerprint for edits/deletions and asserts
provider revisions in a bounded batch. It preserves unrelated rows; edits reject
contacts without writable raw records, and deletion rejects linked read-only data.
Changed/stale contacts fail rather than applying an old draft blindly.

Phone-side deltas upload before server commands execute, so a later server
command is ordered after an offline phone change.
[PhoneContactAccess](../apps/clara-app/system/src/main/kotlin/clara/app/system/contacts/PhoneContactAccess.kt)
owns provider reconciliation and incremental upload. Contact text remains
untrusted external data and cannot grant tool/device authority.

Call/message resolution returns an exact endpoint only when unambiguous;
otherwise it returns candidates for clarification. Linking Clara people does
not silently merge Android provider records.

## Revocation, deletion, and offline behavior

Configuration, selected provider references, and pending changes are committed
locally before the UI reports success. They remain encrypted and retryable
while Core is unavailable. Field-scope reduction removes no-longer-approved
properties from subsequent phone and Core snapshots rather than leaving a
hidden broader copy.

Turning contact access off stops collection. Deleting retained contact data
clears provider mappings and the device snapshot and queues a device-scoped Core purge without
deleting Android contacts or Clara person records. Unpairing and device
revocation remove that phone's contact snapshot and links according to the same
device boundary.

## Verification

Core tests cover configuration authority, field minimization, staged scans,
idempotent batches, incomplete and conflicting scans, device revocation,
search, natural reference ambiguity, aliases and relationships, explicit
person linking, exact duplicate proposals, validated drafts and fingerprint conflicts, and device-scoped
purge. Android tests cover per-field normalization, encrypted retention,
provider changes, selected-contact persistence, permission revocation, draft
recovery, provider writes, deletion, unpairing, and the delegated picker without
broad address-book permission.

The live gate uses disposable real Android provider records and a clean paired
app through v4 Cloudflare to check synchronization and server-authorized provider
writes. It mutates test phone/Core state and must run against an explicitly
chosen disposable device; it was not rerun in the documentation refresh.

```sh
cd apps/clara-app
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-contacts.sh
./gradlew :ui:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=clara.app.ui.contacts.DelegatedContactPickerInstrumentedTest
```

See the [product contract](../apps/clara-app/PRODUCT.md#contacts-and-relationship-knowledge)
and [verification guide](../apps/clara-app/README.md).

Core contact storage uses per-user server files, with staged generations for complete
snapshots and recoverable file acknowledgements. People and links retain their existing
user scope. Phone commands, SQL write receipts and Android persistence keep their
existing owners. See [contact storage and migration](phone-contact-storage.md).
