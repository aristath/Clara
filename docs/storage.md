# Storage and data ownership

The data root is `~/.clara`, derived from the process owner's home in
[paths.ts](../src/lib/server/core/paths.ts). `@/` always expands to it.
The user's `workspace` preference does not redirect databases or Clara Files.
`CLARA_APP_ROOT` changes the checkout/resource root, not the data root.

## Device-wide state

- `shortcodes/`: Clara-owned JSON recipes for inline actions and reversible tool-managed history. Core reads them each generation; [Inline shortcodes](shortcodes.md).

Bundled vocal recordings live in the checkout's `data/female-sounds/`. User-owned
labels and sequence presets live in `users/<user-id>/sound-library.json`; decoded
idle loops are cached in `users/<user-id>/sound-cache/`. See the
[vocal sound library](sound-library.md).

- `playbook-runtime/`: device-wide work requests, runs, step checkpoints, outputs and execution events. [Playbook storage and migration](playbook-runtime-storage.md). `app.sqlite` is retained untouched as a backup; normal runtime never opens it.
- `shared/auth.json` and `shared/paired-devices.json`: authentication and pairing, with current recovery copies. [Authentication storage and migration](authentication-storage.md).
- `shared/status.json`: shared status text and timestamp, with last-good `.bak` recovery. [Status storage and migration](status.md).
- `shared/settings.json`: device-wide settings, with a private last-good `.bak` copy. [Device settings and migration](device-settings.md).
- `shared/events/`: complete per-event/series JSON records, ID-range folders, allocation state, recovery operations and calendar automation delivery records. [Event storage](event-storage.md). Existing `events.sqlite` is retained unchanged as a backup and is never opened by runtime event storage.
- `shared/todos/`: per-task JSON, archive years, bounded allocation state, short-lived recovery operations, and todo automation delivery records. [Todo storage](todo-storage.md). Existing `todos.sqlite` is retained unchanged as a migration backup and is never used by the runtime.
- `shared/users.json`: profile registry and salted PIN hashes.
- `shared/service-auth.json`: trusted service credential.
- `HEARTBEAT.md`: editable generic-autonomy guidance.
- `agents/` and `skills/`: shared instruction overlays.
- `scratchpad/<user-id>/`: persistent general-purpose thoughts, notes and drafts.
- `tool-results/`: legacy output files retained for safekeeping. New exact overflow
  results and ownership metadata live together in `users/<user-id>/chats/.results/`.
  [Result files](../src/lib/server/chat/tool-result-files.ts).
- `run-logs/<run-id>/`: detailed artifacts created when the run logger is used.
- `edge/`: certificates, Cloudflare proxy config, staged uploads, transcription
  caches, and TLS diagnostics. [Edge paths](../src/lib/server/edge/identity.ts).
- `Incoming/Web/` and `Incoming/Android/`: published non-image attachments in Clara Files.

Events, todos and automation rules have separate owners. Legacy SQLite backups do not own migrated runtime state.

Playbook definitions and overrides live under `playbooks/`; artifacts default to
`playbooks/artifacts/<playbook-id>/`. The device-wide playbook runtime stores
work items, runs, steps, and structural events in `playbook-runtime/`.
See [playbooks](playbooks.md) and [playbook queue](playbook-queue.md).

## User-private state

`users/<user-id>/chats/<conversation-id>.md` owns complete conversations and
metadata: titles, privacy, archive state, reactions, receipts and structured
content. `.live/` persists streaming output; `.queue/` and `.runs/` persist accepted
sends and run state. `.results/` holds exact tool-result overflow, and `.recovery/`
holds checkpoint manifests and consumed job versions. `.sync/` contains hashes and phone revision/delete cursors,
without duplicating transcript bodies. See [Markdown chats](markdown-chats.md).

Automation rules, runs, event delivery and historical phone execution grants live
in `users/<user-id>/automations/`. [Automation storage and migration](automation-storage.md).
The legacy automation tables remain untouched backups.

`users/<user-id>/.state.sqlite` uses WAL for independent phone services:

- device-scoped phone calendar links, context, health,
  commands and audit.

The migration copies this independent state from the legacy database and removes
its chat schema. The original `.sessions.sqlite` remains untouched for safekeeping;
Core does not use it after cutover. `users/clara/` holds generic autonomy history,
and normal users each have user-autonomy history.

Captured Android notifications, lifecycle history, notification actions and retention
preferences live in `users/<user-id>/phone-notifications/`. [Incoming notification storage and migration](android-notifications.md#core-storage-and-migration).
Original notification SQL tables remain untouched backups.

Phone contacts, collection preferences, import staging, people and person links live
in `users/<user-id>/phone-contacts/`. [Phone contact storage and migration](phone-contact-storage.md).
Legacy contact SQL rows remain untouched backups.

Versioned SOUL and USER live in `users/<user-id>/identity/soul/` and `identity/user/` as immutable Markdown revisions. See [identity](identity.md).

Generic tool jobs, arguments, results, failure/resume delivery events, and job-owned
workflow/comic checkpoints live in `users/<user-id>/tool-jobs/`. The original SQL
tables remain untouched backups. See [job storage and migration](tool-job-storage.md).

Outgoing notification queues and per-device acknowledgments live in `users/<user-id>/notifications/` as per-notification JSON records. The old notification tables are retained untouched as backups. See [notification storage and migration](notification-storage.md).

Other user files are `settings.json`, `assets/`, `breathing-presets/`,
`working-memory/<conversation-ID-hash>.md`, `himalaya/results/`, and bounded
`context-recovery.jsonl` diagnostics. Conversation recall reads Markdown directly. Assets are
described by private `<asset-id>.meta.json` sidecars alongside their bytes, with last-good `.bak` files. SQLite asset records remain untouched backups. Images/speech are ordinary assets; breathing WAVs
have separate preset metadata. The [media library](media-library.md) combines
both catalogs without duplicating presets; other generated files can be published
with `save_media`. See [media metadata and migration](media-metadata.md).

## Memory and external owners

Unified memories live in `users/<configured-scope>/memories/<collection>/` as
SHA-256-named Markdown files, with the engine's local indexes and optional
embedding cache beside them. The default scope and collection are `clara` and
`clara_memories`. These settings need not match the signed-in profile; local
profiles do not imply per-profile memory isolation. Markdown is authoritative,
indexes are derived, and PostgreSQL/Mem0 is not the current memory backend.
See [memory](memory.md) and [engine maintenance](markdown-memory-engine.md).

The Rust URL summarizer owns `~/.clara-url-summarizer/content.sqlite` and its
config/binaries. ASR/TTS/image/breathing environments and models live outside
`.clara`; their provisioners own them. Android provider originals stay on the
phone; approved copies and linkage belong to the Core user store.

## Backup and recovery

Back up device databases, every user database/assets, profile/service/edge
credentials, instruction overlays, workspace files, and the complete active Markdown memory collection.
Retain historical database backups if still needed; they are not current memory
authority.
Include the summarizer's independent config/cache when it must be retained.
Use SQLite's backup API or stop the app before copying databases: copying only
`.sqlite` files while WAL writers are active can miss committed data.
Preserve device identity and signing credentials during restoration.

Account for pending uploads/work before removing staging. Raw transcripts and
assets are durable user content; context rollover does not remove them.
See [operations](operations.md) and [run logging](run-logging.md).
