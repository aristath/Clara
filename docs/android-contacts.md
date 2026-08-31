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

The encrypted phone mirror retains enough approved data for offline resolution
and queues changes through the authenticated Cloudflare Pipe. Contact observation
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

## Reviewed create and edit

Core may prepare a bounded contact draft for creation or an edit to an exact
shared contact. The phone validates the command, shows a private local
confirmation, and then opens Android's native Contacts insert or edit surface.
The user reviews, changes, saves, or cancels there. Clara deliberately does not
request `WRITE_CONTACTS`, does not write before the editor opens, and reports
only that the native editor was opened—not that Android saved the contact.

Call and message handoffs use contact resolution only to identify a candidate.
Ambiguous matches must be resolved before an exact phone number can be handed
to Android. Contact text is untrusted external data and cannot grant tool or
device authority.

## Revocation, deletion, and offline behavior

Configuration, selected provider references, and pending changes are committed
locally before the UI reports success. They remain encrypted and retryable
while Core is unavailable. Field-scope reduction removes no-longer-approved
properties from subsequent phone and Core snapshots rather than leaving a
hidden broader copy.

Turning contact access off stops collection. Deleting retained contact data
clears the device snapshot and queues a device-scoped Core purge without
deleting Android contacts or Clara person records. Unpairing and device
revocation remove that phone's contact snapshot and links according to the same
device boundary.

## Verification

Core tests cover configuration authority, field minimization, staged scans,
idempotent batches, incomplete and conflicting scans, device revocation,
search, natural reference ambiguity, aliases and relationships, explicit
person linking, exact duplicate proposals, reviewed drafts, and device-scoped
purge. Android tests cover per-field normalization, encrypted retention,
provider changes, selected-contact persistence, permission revocation, draft
recovery, native review, deletion, unpairing, and the delegated picker without
broad address-book permission.

The live acceptance creates a disposable real Android provider contact with a
name, phone, email, organization, birthday, and relationship, pairs a clean app
using only a v4 Cloudflare payload, synchronizes the approved snapshot to Core,
verifies every field there, receives a Core contact-create command through Cloudflare,
opens the native review editor, proves no contact was silently inserted, and
returns an attributable result:

```sh
cd apps/clara-app
ANDROID_SERIAL=emulator-5554 ./scripts/test-live-contacts.sh
./gradlew :ui:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=clara.app.ui.contacts.DelegatedContactPickerInstrumentedTest
```

The fixture contact, pairing identity, and local app state are removed after
the gate.
