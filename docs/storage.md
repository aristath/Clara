# Storage and data ownership

The data root is `~/.clara`, derived from the process owner's home in
[paths.ts](../src/lib/server/core/paths.ts). `@/` always expands to it.
The user's `workspace` preference does not redirect databases or Clara Files.
`CLARA_APP_ROOT` changes the checkout/resource root, not the data root.

## Device-wide state

- `shortcodes/`: Clara-owned JSON recipes for inline actions and reversible tool-managed history. Core reads them each generation; [Inline shortcodes](shortcodes.md).

Bundled vocal recordings live in the checkout's `data/female-sounds/`. User-owned
labels and sequence presets live in `users/<user-id>/sound-library.json`; loop
manifests are stored in `users/<user-id>/sound-cache/`. See the
[vocal sound library](sound-library.md).

- `playbook-runtime/`: device-wide work requests, runs, step checkpoints, outputs and execution events. [Playbook storage](playbook-runtime-storage.md).
- `shared/auth.json` and `shared/paired-devices.json`: authentication and pairing, with current recovery copies. [Authentication storage](authentication-storage.md).
- `shared/status.json`: shared status text and timestamp, with last-good `.bak` recovery. [Status storage](status.md).
- `shared/settings.json`: device-wide settings, with a private last-good `.bak` copy. [Device settings](device-settings.md).
- `shared/events/`: complete per-event/series JSON records, ID-range folders, allocation state, recovery operations and calendar automation delivery records. [Event storage](event-storage.md).
- `shared/todos/`: per-task JSON, archive years, bounded allocation state, short-lived recovery operations, and todo automation delivery records. [Todo storage](todo-storage.md).
- `shared/users.json`: profile registry and salted PIN hashes.
- `shared/service-auth.json`: trusted service credential.
- `HEARTBEAT.md`: editable generic-autonomy guidance.
- `agents/` and `skills/`: shared instruction overlays.
- `scratchpad/<user-id>/`: persistent general-purpose thoughts, notes and drafts.
  Exact tool-result overflow lives in its owning conversation Markdown file.

- `run-logs/<run-id>/`: detailed artifacts created when the run logger is used.
- `edge/cloudflare-proxy.json`: the existing tunnel origin service configuration.
- `audio-transcripts/`: private host transcription cache.
- `Incoming/Web/` and `Incoming/Android/`: legacy workspace attachments; existing links remain readable.

Events, todos and automation rules have separate owners. Historical backups do not own current runtime state.

Playbook definitions and overrides live under `playbooks/`; artifacts default to
`playbooks/artifacts/<playbook-id>/`. The device-wide playbook runtime stores
work items, runs, steps, and structural events in `playbook-runtime/`.
See [playbooks](playbooks.md) and [playbook queue](playbook-queue.md).

## User-private state

Active chats live at `users/<user-id>/chats/<conversation-id>.md`; archived chats
live at `users/<user-id>/chats/archived/<conversation-id>.md`. Delegated worker
conversations live in `users/<user-id>/chats/workers/<conversation-id>.md`, retaining
their original account and access controls. Workers stay in that folder regardless
of archive status. Archive/restore moves ordinary chats while keeping IDs and references stable.
Each file owns the complete conversation and
its necessary state: metadata, original messages/reasoning, attachment references,
compaction, actions, accepted input, follow-ups, note, bookmark and read state.
Streaming text, model-request inspection and message vectors are held in memory.
The profile-level `.message-sequence` preserves numeric ID allocation.
See [Markdown chats](markdown-chats.md).

Automation rules, runs, event delivery live
in `users/<user-id>/automations/`. [Automation storage](automation-storage.md).
The legacy automation tables remain untouched backups.

Existing retired phone directories and historical backups remain untouched archival data; the wrapper does not initialize, read or synchronize them.

Versioned SOUL and USER live in `users/<user-id>/identity/soul/` and `identity/user/` as immutable Markdown revisions. See [identity](identity.md).

Chat actions and their outcomes live in the owning conversation. Standalone
pending actions live in `users/<user-id>/actions/<action-id>.md`; completed assets
retain their own metadata. Neither path uses a separate job ledger or redundant
backup files. See [action storage](tool-job-storage.md).

User notices are ordinary messages in the Notifications conversation, with deduplication metadata saved atomically in that chat. See [notifications](notifications.md).

Other user files are `settings.json`, `assets/`, `breathing-presets/`,
`himalaya/results/`, and other feature-owned data. Context diagnostics use the transient activity stream. Conversation recall reads Markdown directly. Assets are
described by private `<asset-id>.meta.json` sidecars alongside their bytes, with last-good `.bak` files. Historical asset archives remain untouched. Images/speech are ordinary assets; breathing WAVs
have separate preset metadata. The [media library](media-library.md) combines
both catalogs without duplicating presets; other generated files can be published
with `save_media`. See [media metadata](media-metadata.md).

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
`.clara`; their provisioners own them. The Android wrapper accesses only explicitly selected upload/download destinations.

## Backup and recovery

Back up device databases, every user database/assets, profile/service/edge
credentials, instruction overlays, workspace files, and the complete active Markdown memory collection.
Retain historical database backups if still needed; they are not current memory
authority.
Include the summarizer's independent config/cache when it must be retained.
For the URL summarizer's database, use its backup API or stop that service before
copying its database and sidecars so committed cached articles are included.
Preserve device identity and signing credentials during restoration.

Account for pending uploads/work before removing staging. Raw transcripts and
assets are durable user content; context rollover does not remove them.
See [operations](operations.md) and [run logging](run-logging.md).
