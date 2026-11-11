# Identity and soul updates

Each login profile owns its SOUL and USER independently.
Private thinking under the internal `clara` scope uses the main profile's
subconscious SOUL collection, selected by `server.defaultUserId` in
[runtime settings](../data/runtime.json). It does not load that user's USER document. Foreground and
subconscious have separate modules, including CORE. Private physical files end
in `-SUBCONSCIOUS.md`; model tools use logical names and select the correct
collection automatically. See [SOUL modules](soul-modules.md) for authoring,
ordering and physical storage.
Revisions live in `~/.clara/users/<user-id>/identity/soul/` and `identity/user/`.
USER revisions use numbered Markdown files.
Each contains a JSON metadata header (version, original
update time, content checksum) followed by the exact identity text. The newest
readable revision is current. Temporary writes are ignored; damaged revisions
remain available for repair while an earlier readable revision keeps Clara working.
If every revision is unreadable, chat continues without that document, editors
report the problem, and saving cannot replace the damaged history with empty text.
Runtime identity reads and writes use the versioned files.
New profiles receive a first SOUL revision from [the SOUL seed](../data/soul-seed.md)
when created or first logged in. USER starts empty. Seeding never replaces existing
revisions, including deliberately cleared or damaged history. New SOUL revisions
publish all Markdown modules and their manifest together in a numbered folder.
Login waits for healthy seeding. If seeding or an earlier queued identity write
needs recovery, authentication continues while initialization remains queued and
retries automatically.

The [Go identity package](../packages/identity) owns these rules, using the shared
[Go storage package](../packages/storage) for filesystem operations. The TypeScript
facade preserves HTTP/tool results and error classes; its mutation functions are
awaited so retries leave Core responsive. Prepared publications retain the intended
revision and original directory identity in Core memory. A lost worker reply or
post-publication flush error is reconciled against the completed revision without
creating another one. Temporary storage errors and unreadable publication receipts
keep the edit pending. If storage is replaced or missing, the write waits for the
original directory to return. Core queues writes for each identity owner, so
combined SOUL/USER editor saves cannot interleave with its other identity writes.
Other profiles continue independently. If a filename or path cannot be stored, the
editor retains the draft and explains how to correct it; subsequent edits can
proceed. Existing paths and file formats are used directly.

## How Clara changes identity

`propose_identity_edit` waits for the saved verdict. Completion alone does not establish approval; inspect the verdict before claiming publication.

The selected SOUL is already in Clara's context; another read is optional.
`read_identity({"key":"soul"})` lists only her own logical module names, ordered
compositions, and instructions for requesting text. To read selected modules,
use `read_identity({"key":"soul","modules":["SOUL-CREATIVITY.md"]})`.
Only the selected text is returned, including unused modules when requested.
Clara controls module content and ordering; operator editing is not a prerequisite.

Use `propose_identity_edit` for a model-initiated change. For SOUL, supply
`rationale` and the `modules` and/or
`compositions` to change. Omitted modules and context lists are preserved. Each
supplied module is its complete Markdown text; `null` removes it. Each supplied
composition is the complete ordered filename list for that context. Removing a
referenced module requires updating its lists in the same proposal.
See [SOUL modules](soul-modules.md) for complete examples and constraints.

MAGI receives the proposing voice's entire current and proposed SOUL, including
its unused modules and available compositions, plus a change summary and Clara's reasons. It reviews the whole
coherent proposal with the existing 2-of-3 mechanism. An approved change publishes
all modules and ordering atomically as one revision. Rejection, invalid input,
cancellation or a review error leaves everything unchanged. If another writer
edits during review, the conflict result retains the complete `proposed_soul`;
optionally read the affected modules, reconcile and propose again. No foreground approval is
required for a subconscious proposal. Inner contexts permit reviewed SOUL
proposals by default while filesystem writes and shell remain denied. An explicit
stored tool blacklist is still respected.

USER remains a single document: `read_identity({"key":"user"})` returns its
text; propose `key: "user"`, `content` (the complete new text), and
`rationale`. The harness handles versioning and concurrent-edit protection internally. `content` also works for a
CORE-only SOUL, but is rejected for a modular SOUL to prevent flattening it.
Only `soul` and `user` are accepted as keys. Private thinking can read and edit
its own SOUL modules, not foreground modules or another profile's USER document.

SOUL describes Clara's identity and instructions; USER describes the active user.
Use the [memory tools](memory.md) for ordinary remembered facts and
[conversation memory](scratchpad.md) for working conversation state.
Do not overwrite numbered identity revision files using filesystem tools.

## Editing and restoration

`GET /api/identity` returns `{soul, user, versions: {soul, user}, nextVersions: {soul, user}}` for the active
profile, plus `soulDefinition` with all modules and context compositions. PUT
accepts a complete SOUL definition or USER text and their starting
versions in `expectedVersions`. Unchanged saves do nothing. A changed starting
version returns HTTP 409 and leaves the draft and stored identity intact.
Phone whole-document SOUL editing applies to CORE-only identities. Once modules
have been added, use the web module editor; a flat phone edit is rejected rather
than discarding the module structure. The phone still reads the assembled SOUL.
A successful PUT returns the exact saved `versions` so edits typed while a save is
pending retain their text and use the acknowledged version on the next save.
`/api/identity/versions?target=soul|user` lists that profile's readable revisions and `nextVersion`.
The server supplies the next revision number because damaged revisions still occupy
their numbers. Android uses it for queued edits and restores, including saved drafts.
POST `/api/identity/restore` accepts `target`, `version`, and `expectedVersion`, then
appends the old content as a new revision instead of replacing history.

A save flushes a private temporary file and publishes it without replacing an
existing revision. Independent writers cannot overwrite each other's revisions.
Desktop browsers and the Android wrapper use the same hosted web editor and
versioned identity API. The editor retains drafts and their starting versions,
including text entered while a save is pending. A newer edit still causes a
conflict rather than being silently overwritten.

The contextual `propose_identity_edit` tool uses key `soul` or `user` within the
active profile, obtains a MAGI verdict, and saves only `CONSENSUS: approve`.
A newer edit during review leaves the proposed draft available and the current
identity unchanged. Generic file writes cannot overwrite
managed identity revisions, including through symlink aliases. See [agents](agents.md).
Chat rebuilds identity context on each run. Private autonomy loads the main profile's subconscious
SOUL without a USER document; user autonomy loads
the matching profile's SOUL and USER. Other users' SOULs remain independent;
new profiles start with the seed, not a copy of another user's personal identity.

## Daily reaction-driven update

[Go SOUL runtime](../packages/core/domains/soul_runtime.go) owns the daily
03:00 process-local schedule, manual updates, model/MAGI execution and recovery.
It is enabled unless `soulUpdate.enabled` is explicitly false. The current
schedule defines a daily trigger, with no additional maintenance window or idle
gate. Explicit manual commands do not consult scheduler enablement.
Login profiles are discovered for each cycle and deduplicated. Healthy profiles
continue independently when another profile needs repair. Manual updates targeting
`clara` use its private reactions and edit only the subconscious collection.

At least 100 unprocessed reactions belonging to the profile are required; up to
200 are selected with context by the conversation owner. The pipeline summarizes
patterns, judges whether change is warranted, asks MAGI to approve the brief and
reviews at most five drafts. Drafts contain complete logical module definitions
and ordered compositions for the proposing voice. Other voices and unused modules
remain intact. Invalid definitions return as draft feedback before MAGI review.
A successful review needs `TALLY: 3/3`.

The identity owner publishes with the original expected version and verifies
read-back. Identity conflicts and infrastructure failures leave reactions pending.
No-change, rejected, exhausted and successful reviews acknowledge only the original
reviewed reaction observations; newer reactions stay pending.

Prompts remain under [data/soul](../data/soul). The pipeline snapshots device LLM
settings and has a one-hour deadline per review. Native activity reports started,
finished and failed reviews. Existing execution-host continuations retain requests,
returned outcomes, prepared identity publications and reaction guards across Core
replacement; recovery does not resubmit accepted model/MAGI work. Full quiescence
stops admission and drains accepted work. Core replacement detaches observers.

The native operator command addresses the running Core owner over its private
Unix socket. It never opens a second store or falls back to offline execution:

```sh
.bin/clara-soul update --user <profile-id>
.bin/clara-soul count --user <profile-id> --threshold 100
.bin/clara-soul list --user <profile-id> --limit 200
.bin/clara-soul mark --user <profile-id> < reviewed-reactions.json
.bin/clara-soul inspect --user <profile-id>
```

Update and mark change real identity/reaction state. Use `--id <invocation-id>`
to reconnect to an unacknowledged command after a transport failure; retain the
reported ID. Ctrl-C explicitly cancels that invocation. Terminal results remain
with the owner until the command receives and acknowledges them. `inspect` reports
schedule/admission metadata without triggering a review or consuming reactions.
