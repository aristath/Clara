# Storage and data ownership

The data root is `~/.clara`, derived from the process owner's home in
[paths.ts](../src/lib/server/core/paths.ts). `@/` always expands to it.
The user's `workspace` preference does not redirect databases or Clara Files.
Conversation [goals](chat-goals.md) live in the user's existing `sessions.meta.goal`
JSON. Goals and their queue continuations use server-owned SQLite storage; browser
storage is not involved.
`CLARA_APP_ROOT` changes the checkout/resource root, not the data root.

## Device-wide state

- `app.sqlite`: device settings, auth state, status, versioned identity, paired devices, and Pipe idempotency state. [App stores](../src/lib/server/core/app-db).
- `events.sqlite`: Clara events/recurrence, including Android imports. [Event store](../src/lib/server/events/store.ts).
- `todos.sqlite`: todos, tags, order, and dependencies. [Todo store](../src/lib/server/todos/store.ts).
- `shared/users.json`: profile registry and salted PIN hashes.
- `shared/service-auth.json`: trusted service credential.
- `HEARTBEAT.md`: editable generic-autonomy guidance.
- `agents/` and `skills/`: shared instruction overlays.
- `scratchpad/<user-id>/`: persistent general-purpose thoughts, notes and drafts.
- `tool-results/<UTC-date>/`: full oversized tool outputs; originating user
  databases hold ownership metadata. [Result files](../src/lib/server/chat/tool-result-files.ts).
- `run-logs/<run-id>/`: detailed artifacts created when the run logger is used.
- `edge/`: certificates, Cloudflare proxy config, staged uploads, transcription
  caches, and TLS diagnostics. [Edge paths](../src/lib/server/edge/identity.ts).
- `Incoming/Web/` and `Incoming/Android/`: published non-image attachments in Clara Files.

Events, todos, URL-cache content, and automation rules are not all stored in `app.sqlite`.

Playbook definitions and overrides live under `playbooks/`; artifacts default to
`playbooks/artifacts/<playbook-id>/`. The restored device-wide playbook runtime stores
work items, runs, steps, and structural events in `app.sqlite`.
See [playbooks](playbooks.md) and [playbook queue](playbook-queue.md).

## User-private state

`users/<user-id>/.sessions.sqlite` uses WAL and owns:

- sessions, raw messages, reactions, privacy state, chat stream replay, run
  records, and durable chat queue;
- context snapshots, summaries, source links, and tool-result metadata;
- durable tool jobs, results, dependencies, failure-delivery outbox, ID-only recovery
  manifests, and per-run/per-result incorporation markers;
- notification history/delivery state;
- automation rules, runs, events/outbox, and phone execution grants; and
- device-scoped phone notifications, contacts, calendar links, context, health,
  commands, and audit.

[user-db.ts](../src/lib/server/core/user-db.ts) and domain stores initialize these
tables. `users/clara/` holds generic autonomy history; normal users each have
user-autonomy history.

Other user files are `settings.json`, `assets/`, `breathing-presets/`,
`working-memory/<conversation-ID-hash>.md`, `himalaya/results/`, and bounded
`context-recovery.jsonl` diagnostics. Conversation memory is loaded from files before
model requests and retained across compaction/restarts. Assets are
indexed by the user's database. Images/speech are ordinary assets; breathing WAVs
have separate preset metadata. The [media library](media-library.md) combines
both catalogs without duplicating presets; other generated files can be published
with `save_media`.

## External owners

Semantic memory belongs to Mem0, normally PostgreSQL/pgvector. Default collection,
database, and memory `user_id` are `clara_memories`, `clara_memories`, and `clara`.
Local profiles do not imply per-profile semantic-memory isolation. See [memory](memory.md).

The Rust URL summarizer owns `~/.clara-url-summarizer/content.sqlite` and its
config/binaries. ASR/TTS/image/breathing environments and models live outside
`.clara`; their provisioners own them. Android provider originals stay on the
phone; approved copies and linkage belong to the Core user store.

## Backup and recovery

Back up device databases, every user database/assets, profile/service/edge
credentials, instruction overlays, workspace files, and PostgreSQL memory.
Include the summarizer's independent config/cache when it must be retained.
Use SQLite's backup API or stop the app before copying databases: copying only
`.sqlite` files while WAL writers are active can miss committed data.
Preserve device identity and signing credentials during restoration.

Account for pending uploads/work before removing staging. Raw transcripts and
assets are durable user content; compaction does not remove them.
See [operations](operations.md) and [run logging](run-logging.md).
