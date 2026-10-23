# Identity and soul updates

Each login profile owns its SOUL and USER independently.
Private thinking under the internal `clara` scope uses the main profile's
subconscious SOUL collection: `CLARA_USER_ID`, then `CLARA_DEFAULT_USER`,
defaulting to `user-1`. It does not load that user's USER document. Foreground and
subconscious have separate modules, including CORE. Private physical files end
in `-SUBCONSCIOUS.md`; model tools use logical names and select the correct
collection automatically. See [SOUL modules](soul-modules.md) for authoring,
ordering, physical storage and exact migration.
Revisions live in `~/.clara/users/<user-id>/identity/soul/` and `identity/user/`.
USER and historical single-document SOUL revisions use numbered Markdown files.
Each contains a JSON metadata header (version, original
update time, content checksum) followed by the exact identity text. The newest
readable revision is current. Temporary writes are ignored; damaged revisions
remain available for repair while an earlier readable revision keeps Clara working.
If every revision is unreadable, chat continues without that document, editors
report the problem, and saving cannot replace the damaged history with empty text.
Runtime identity reads and writes never use SQLite.
New profiles receive a first SOUL revision from [the SOUL seed](../data/soul-seed.md)
when created or first logged in. USER starts empty. Seeding never replaces existing
revisions, including deliberately cleared or damaged history. New SOUL revisions
publish all Markdown modules and their manifest together in a numbered folder.

## How Clara changes identity

`propose_identity_edit` defaults to async. Add
`"_execution":{"mode":"wait"}` when the saved verdict is needed immediately,
or use the accepted `data.job_id` with [tool jobs](tool-jobs.md). An accepted
job alone does not mean MAGI approved or the identity version was published.
The outcomes described below are completed proposal results.

Discover the identity tools with `tools_list({"group":"identity"})`. Call
`read_identity({"key":"soul"})` to read every module belonging to the calling voice, its ordered
compositions and the current revision. Clara controls both module content and the
JSON ordering stored in `manifest.json`; operator editing is not a prerequisite.

Use `propose_identity_edit` for a model-initiated change. For SOUL, supply
`expected_version` from that read, `rationale`, and the `modules` and/or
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
read the new identity, reconcile and propose again. No foreground approval is
required for a subconscious proposal. Inner contexts permit reviewed SOUL
proposals by default while filesystem writes and shell remain denied. An explicit
stored tool blacklist is still respected.

USER remains a single document: `read_identity({"key":"user"})` returns its
version and text; propose `key: "user"`, `content` (the complete new text),
`rationale`, and optionally `expected_version`. `content` also works for a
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
Older Android builds are supported at the phone bridge: saves containing both
documents and no revision fields retain their previous last-write-wins behavior;
legacy restores likewise use the current revision. Versioned phone requests and
the web API retain stale-write protection. Existing phone outbox items remain usable.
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
Web and Android keep identity drafts and starting versions together; Android also
preserves these preconditions in its offline outbox. Phone synchronization includes
only the owning profile's SOUL and USER. Saves explicitly wake synchronization.
If identity history is unreadable, sync omits the identity entity so the phone retains
its cached copy; other data continues syncing and identity is retried on the next sync.
Android's **Review latest identity** shows the canonical documents without queued
edits. **Keep my edits** preserves the text with the reviewed starting versions;
**Use Clara's version** replaces it with the reviewed text. Both retire rejected
identity writes only after the chosen text is saved durably. A newer edit after
review still causes a conflict rather than being silently overwritten.

The contextual `propose_identity_edit` tool uses key `soul` or `user` within the
active profile, obtains a MAGI verdict, and saves only `CONSENSUS: approve`.
A newer edit during review leaves the proposed draft available and the current
identity unchanged. Generic file writes cannot overwrite
managed identity revisions, including through symlink aliases. See [agents](agents.md).
Chat rebuilds identity context on each run. Private autonomy loads the main profile's subconscious
SOUL and the shared HEARTBEAT without a USER document; user autonomy loads
the matching profile's SOUL and USER. Other users' SOULs remain independent;
new profiles start with the seed, not a copy of another user's personal identity.

## Daily reaction-driven update

[soul/update.ts](../src/lib/server/soul/update.ts) runs in-process at 03:00 local
process time. It is enabled unless `soulUpdate.enabled` is explicitly false.
The scheduler reviews login profiles independently, without a duplicate internal
SOUL review. Manual updates targeting `clara` use its private reactions and edit only the
subconscious collection. A
failed profile does not prevent the remaining profiles from being reviewed.

At least 100 unprocessed reactions belonging to the profile are required; up to
200 are fetched with context. The pipeline summarizes patterns, judges whether
change is warranted, asks MAGI to approve the brief, and reviews at most five
drafts. Drafts are complete logical JSON definitions for the proposing voice:
all its modules and available ordered compositions are supplied to draft and
review steps. The other voice's identity is preserved unchanged. Invalid definitions are
returned as draft feedback before MAGI review, and cannot be published. A
successful final review needs `TALLY: 3/3`. Saving creates an identity
revision and verifies read-back. A superseded draft remains in the run log and
its reactions stay pending for a later review. Other processed terminal outcomes
mark only that profile's reactions processed; below-threshold work does not.

Prompts live under [data/soul](../data/soul); the job uses current [file-based device LLM
settings](device-settings.md), including the normal defaults and recovery behavior. It has a one-hour deadline per review and writes detailed
[run logs](run-logging.md). The manual command
`node scripts/run-soul-update.mjs --user <profile-id>` uses the same scoped pipeline.
It changes real identity/reaction state and is not a read-only diagnostic.
The reactions helper likewise requires `--user <profile-id>`.

## Migration from SQLite

Stop Core and any manual SOUL updates before conversion. Run with the same home
and data ownership as Core:

```sh
node scripts/migrate-identities.mjs --dry-run
node scripts/migrate-identities.mjs
node scripts/migrate-identities.mjs --verify
```

`--root <directory>` selects a copy or temporary data root for rehearsal. The
migration opens `app.sqlite` read-only, retains every version number, timestamp,
and exact text (including duplicate revisions), copies the former shared SOUL
history to every existing login profile, and copies each USER history to its owner.
Profiles are discovered from the registry, user directories, and legacy identity
keys; the configured main user is always included. Internal `clara` uses the main
user's migrated SOUL and receives no separate SOUL or USER history.

Each complete history is staged before publishing its directory. A repeated run
preserves existing destination identities, including later edits. Verification
compares every source revision exactly and allows additional newer revisions;
it never repairs or overwrites destination files. The source records remain
untouched for migration backup. Start the new Core after successful verification.
Empty destinations or ones containing only private interrupted writes are recovered.
Their previous directories are retained beside the completed history with an
`.interrupted` suffix; numbered revisions and unrecognized files are never replaced.
