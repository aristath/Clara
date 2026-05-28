# Clara Shared-State Investigation

Status: live migration completed. Clara services are running on the live Pi.

## User-Approved Direction

The target model is one shared Clara with multiple human users:

- Login/PIN/profile remains per-user.
- Chat sessions/history remains per-user.
- USER.md remains per-user.
- SOUL.md should be shared.
- Long-term Mem0 memory should be shared.
- Working memories should be shared.
- Tasks should be global, not user-scoped.
- Task output/workspace paths should not live under a human user folder by
  default.

## Current Code Shape

User context is carried with AsyncLocalStorage:

- `src/lib/server/core/users.ts`
  - `currentUserId()`
  - `runWithUserContext(userId, fn)`
  - `userDataDir(userId) = ~/.clara/users/<id>`

Identity is currently fully per-user:

- `src/lib/server/core/identity.ts`
  - reads `~/.clara/users/<id>/identity/SOUL.md`
  - reads `~/.clara/users/<id>/identity/USER.md`
  - writes both files to that same per-user identity directory

Settings are split:

- Device settings are shared in `app.sqlite` under `device_settings`.
- User preferences are per-user in `~/.clara/users/<id>/settings.json`.
- Current `loadSettings()` merges device settings with current-user prefs.
- Current per-user prefs include `contextSize`, `workspace`, and
  `memoryContext`.
- Stale device-style fields in a per-user settings file are ignored by current
  code, but they can still create confusion.

Sessions are per-user:

- `src/lib/server/core/user-db.ts`
  - opens `~/.clara/users/<id>/.sessions.sqlite`
  - contains sessions, messages, reactions, chat embeddings, chat memory review
    cursors, chat run records/events, and asset metadata

Chat-upload assets are per-user:

- `src/lib/server/chat/assets.ts`
  - stores files under `~/.clara/users/<id>/assets`
  - stores metadata in that user's `.sessions.sqlite`

File browser storage is already shared:

- `src/lib/server/files/workspace.ts`
  - `workspaceFileRoot(_userId?)` ignores user id
  - root is `~/.clara`

Scratchpad is currently per-user:

- `src/lib/server/scratchpad/paths.ts`
  - `scratchpadRoot(userId?) = ~/.clara/users/<id>/scratchpad`

Task execution is currently user-contextual:

- `scheduled_tasks.run_as_user_id`
- `work_queue.run_as_user_id`
- `task_runs.triggering_user_id`
- `task_runs.run_as_user_id`
- scheduler enqueues cron work as `DEFAULT_USER_ID`
- scheduled/manual task execution runs under `runWithUserContext(runAsUserId)`
- shell steps receive `CLARA_USER_ID=currentUserId()`
- task workspace defaults come from merged settings, so `@/` currently depends
  on the running user preference/default workspace

Working memories are currently user-scoped:

- `app.sqlite.working_memories.user_id`
- `formatWorkingMemoryContext(currentUserId(), ...)`
- memory tools pass `currentUserId()` into working-memory create/list/update/delete
- ownership checks block updates/deletes when `memory.userId !== current user`

Mem0 long-term memory namespace is config-scoped:

- `normalizeMem0Config(settings).userId`
- store/search/get/update/delete all filter by that Mem0 `userId`
- current default fallback is `DEFAULT_USER_ID`, but live device settings
  explicitly set the effective Mem0 user.

Telegram is user-routed:

- shared config maps Telegram users to Clara `userId`
- inbound Telegram messages run inside `runWithUserContext(route.userId)`
- Telegram session/history therefore lands in that user's session DB

## Live Pi Pre-Migration Facts

Host checked: `192.168.1.229`.

Current code on Pi:

- branch: `main`
- commit: `1e8bc36`

Service state before migration:

- `clara.service`: inactive
- `clara-avatar.service`: inactive
- `clara-device-metrics.service`: inactive
- `openmemory.service`: inactive
- `openmemory-dafni.service`: inactive

Backups created:

- filesystem copy: `~/.clara.bak`
- PostgreSQL logical dump:
  `~/.clara.bak/postgres/clara_memories-20260528T054132Z.dump`
- dump verified with `pg_restore -l`
- dump SHA256:
  `d5cd2b1ae995ff1e94cad5a6cc267e6a4845c4623991c683fb20230c03466515`

Storage shape:

- `~/.clara/app.sqlite`
- `~/.clara/identity/SOUL.md`
- `~/.clara/.sessions.sqlite` exists as legacy/root DB
- `~/.clara/shared/users.json`
- `~/.clara/shared/telegram.json`
- `~/.clara/shared/service-auth.json`
- `~/.clara/users/ari/.sessions.sqlite`
- `~/.clara/users/ari/settings.json`
- `~/.clara/users/dafni/.sessions.sqlite`
- `~/.clara/users/dafni/settings.json`

Live users:

- `ari`
- `dafni`

Live DB counts:

- scheduled tasks: `43`, all `run_as_user_id=ari`
- work queue total: `1922`, all `run_as_user_id=ari`
  - historical statuses: `done=1684`, `error=234`, `cancelled=4`
  - no active `queued`, `claimed`, or `running` rows were present in the
    checked snapshot
- task runs total: `1895`, all `run_as_user_id=ari`, triggering user `ari`
  - statuses: `succeeded=1659`, `failed=232`, `cancelled=4`
- scheduled task state: `idle=36`, `disabled=7`
- working memories: `78`, all `user_id=ari`

Live sessions:

- Ari sessions DB: `16` sessions, `288` messages, `26` assets, `242` embeddings
- Dafni sessions DB: `1` session, `0` messages, `0` assets, `0` embeddings
- legacy root `.sessions.sqlite` exists but did not return normal counts in the
  quick query

Live identity files:

- shared `~/.clara/identity/SOUL.md`: exists
- Ari `~/.clara/users/ari/identity/SOUL.md`: exists
- Ari `~/.clara/users/ari/identity/USER.md`: exists
- Dafni identity files were not found in the quick listing

Live settings:

- effective Mem0 user from device settings: `ari`
- Mem0 collection: `clara_memories`
- MCP servers in device settings: `2`
- Ari user settings keys: `contextSize`, `memoryContext`, `workspace`
- Dafni user settings includes stale device-style keys:
  - `defaultModel`
  - `llmApiKey`
  - `llmBaseUrl`
  - `mcpServers`
  - `memoryStore`
  - `postRunHook`
  - plus valid user prefs
- Dafni stale `memoryStore.mem0.userId` is `dafni`, but current code ignores
  that because user prefs do not load device fields.

Live Mem0 rows:

- effective Mem0 user id: `ari`
- `clara_memories`: `ari:21937`
- `clara_memories_entities`: `ari:967`

## Main Risk

The dangerous part is not Mem0 alone. The dangerous part is that "user" is
currently doing too many jobs:

- human login identity
- prompt USER.md identity
- chat/session storage selector
- task runtime selector
- default task workspace selector
- scratchpad selector
- working-memory ownership selector
- shell environment value
- Telegram routing target

The migration needs to split these meanings explicitly instead of replacing
`ari` with `clara` everywhere.

## Proposed Scope Split

Keep per-human:

- auth/login/PIN/profile
- `USER.md`
- chat sessions/messages/reactions/chat embeddings
- chat-upload assets
- user UI preferences where genuinely personal
- Telegram routing to a human user for session ownership

Make shared Clara state:

- `SOUL.md`
- Mem0 user namespace, likely `clara`
- working memories
- task definitions
- scheduled/manual task runtime context
- default task workspace
- scratchpad/task scratch area, if used by tasks

Already shared:

- device settings in `app.sqlite`
- MCP configuration
- tool permissions
- files browser root
- agents/skills overlays
- run logs/artifacts under shared Clara data

## Migration Shape

Investigation-derived shape, not yet implemented:

1. Add explicit shared Clara scope/path helpers.
2. Change identity loading so:
   - `SOUL.md` reads/writes shared `~/.clara/identity/SOUL.md`
   - `USER.md` reads/writes `~/.clara/users/<id>/identity/USER.md`
3. Change default workspace for global/task execution away from
   `~/.clara/users/<id>`.
4. Change working-memory APIs/tools/context to use shared Clara memory scope
   instead of `currentUserId()`.
5. Change Mem0 effective user to shared `clara`.
6. Migrate existing live Mem0 rows from `user_id='ari'` to `user_id='clara'`
   after backup and dry-run counts.
7. Migrate `working_memories.user_id` from `ari` to shared scope after backup.
8. Decide how to handle historic `run_as_user_id=ari` rows:
   - likely preserve history fields for old runs,
   - make new scheduled/manual task execution use shared/global runtime.
9. Clean stale per-user device settings after shared model works.
10. Verify Ari and Dafni can each:
    - log in separately,
    - see their own chat sessions,
    - use different USER.md,
    - access the same Clara memory,
    - run global tasks into shared task workspace,
    - avoid resurrecting stale Dafni Mem0/MCP config.

## Task Markdown Path Audit

Status: live overlay task files were updated after backup.

Task definitions come from:

- core repo tasks: `data/tasks/*.md`
- overlay/live tasks: `~/.clara/tasks/*.md`
- overlay tasks override core tasks with the same id

Active live Pi overlay task files before migration:

- `analyze-macro-bucket.md`
- `analyze-security.md`
- `rate-portfolio.md`
- `rate-security.md`
- `refresh-macro-buckets.md`
- `refresh-securities-universe.md`
- `schedule-next-macro-analysis.md`
- `schedule-next-security-analysis.md`
- `soul-update.md`

Core task files:

- `chat-memory-review.md`
- `cleanup-scratchpads.md`
- `log.md`
- `post-run-retrospective.md`
- `soul-update.md`

The main path pattern in the finance tasks is:

- `root = pathlib.Path("@/scratchpad/tasks")`
- JavaScript equivalents use `const root = "@/scratchpad/tasks";`

Today `@/` expands through the current task runtime workspace. Because tasks run
as `ari`, the effective live path is:

- `~/.clara/users/ari/scratchpad/tasks`

That is the path that currently contains the real finance artifacts:

- `securities-universe.json`
- `macro-buckets.json`
- `rate-portfolio/latest.json`
- `analyze-security/*.md`
- `analyze-security/*.summary.md`
- `analyze-security/*.profile.json`
- `analyze-macro/*.md`
- working folders under `.work`

Pre-migration size/count snapshot:

- `~/.clara/users/ari/scratchpad/tasks` is about `14M`
- security/macro artifacts are present there
- no shared replacement task-data path was found yet under quick checks like
  `~/.clara/scratchpad/tasks`, `~/.clara/tasks-data`, or `~/.clara/task-data`

Live overlay task changes made:

- backup: `~/.clara/tasks.bak-20260528T055838Z`
- immediate `~/.clara/tasks/*.md` files no longer contain
  `@/scratchpad/tasks`
- finance task paths now use `~/.clara/task-data`
- finance task safety guards now check `~/.clara/task-data`
- live overlay `soul-update.md` was replaced with the multi-user core task
  after backup

Follow-up fix:

- `soul-update` was redesigned to read and mark pending reactions across all
  per-user session DBs via `scripts/soul-reactions.mjs`
- the task now reads/writes shared `~/.clara/identity/SOUL.md`
- the core task is enabled again after the multi-user reaction fix
- live manual verification run:
  `e3abddce-8ff5-4710-9a66-4f016bd8481d`
  - triggering user: `ari`
  - run-as user: `clara`
  - status: `succeeded`
  - pending reaction count was below threshold, so no SOUL write or reaction
    marking occurred

### Task Files That Need Path Restructure

Finance/security task chain:

- `refresh-securities-universe.md`
  - writes `@/scratchpad/tasks/securities-universe.json`
  - should write to a shared task-data path.

- `refresh-macro-buckets.md`
  - reads `@/scratchpad/tasks/securities-universe.json`
  - writes `@/scratchpad/tasks/macro-buckets.json`
  - should use the same shared task-data path.

- `analyze-security.md`
  - reads `@/scratchpad/tasks/securities-universe.json`
  - writes under `@/scratchpad/tasks/analyze-security`
  - writes `.md`, `.summary.md`, `.profile.json`, and `.work`
  - has a safety check that currently requires the work path to include
    `~/.clara/users`; that will fail after global task workspace migration.

- `schedule-next-security-analysis.md`
  - reads the universe and summary files from `@/scratchpad/tasks`
  - checks `rate-portfolio/latest.json`
  - queues `analyze-security` and `rate-portfolio`
  - should become path-independent from any human user workspace.

- `rate-portfolio.md`
  - reads `@/scratchpad/tasks/securities-universe.json`
  - reads `@/scratchpad/tasks/analyze-security/*.summary.md`
  - writes under `@/scratchpad/tasks/rate-portfolio`
  - should use shared task-data path.

- `analyze-macro-bucket.md`
  - reads `@/scratchpad/tasks/macro-buckets.json`
  - writes under `@/scratchpad/tasks/analyze-macro`
  - has the same `~/.clara/users` safety check problem.

- `schedule-next-macro-analysis.md`
  - reads `@/scratchpad/tasks/macro-buckets.json`
  - checks `@/scratchpad/tasks/analyze-macro/*.md`
  - queues `analyze-macro-bucket`
  - should use shared task-data path.

- `rate-security.md`
  - reads universe, macro buckets, security reports, and macro reports from
    `@/scratchpad/tasks`
  - writes under `@/scratchpad/tasks/rate-security/<symbol>`
  - has the same `~/.clara/users` safety check problem.

### Identity/Chat Tasks Are Different

`soul-update.md` is not just a path rewrite:

- It currently reads reactions from `@/.sessions.sqlite`.
- It reads/writes `@/identity/SOUL.md`.
- After global task workspace migration, `@/.sessions.sqlite` would point at a
  shared/global workspace, not the per-human chat DB.
- Since chat sessions and reactions are intentionally per-user, this task must
  not run during the migration.
- Decision: disable `soul-update` now.
- Later fix: make it aggregate reactions from both per-user session DBs before
  writing the shared SOUL.

The `SOUL.md` paths in `soul-update.md` should become shared identity paths, but
the reaction DB access must not accidentally switch to the legacy root
`.sessions.sqlite`.

`chat-memory-review.md` uses `scripts/chat-memory-review.mjs`:

- The script uses current user context through the sessions DB helpers.
- Follow-up fix: the script now iterates all per-user session DBs and includes
  `user_id` in each review item so the cursor is marked in the correct user DB.
- Stored durable memories go through the shared Clara memory API.

`log.md` currently stores taxonomy aliases under:

- `~/.clara/users/<user>/log/taxonomy.json`

It also sends memory writes with:

- `x-clara-user: process.env.CLARA_USER_ID || "ari"`

If logs should feed shared Clara memory, this task needs cleanup:

- taxonomy path should probably be shared by domain, not per-human, unless the
  aliases are genuinely personal;
- the service user header should not decide memory namespace after memory is
  global.

`cleanup-scratchpads.md` currently deletes old files under:

- `~/.clara/users/*/scratchpad`

Follow-up fix: `cleanup-scratchpads` still cleans per-user scratchpads, and now
also cleans stale files under shared task `.work` directories in
`~/.clara/task-data`. It does not delete final task artifacts directly.

### Implementation Implications

Do not rely on changing `@/` alone.

The task markdown files embed assumptions that will break or become misleading:

- safety checks that require `~/.clara/users`
- task data paths under `scratchpad/tasks`
- identity tasks using `@/.sessions.sqlite`
- log taxonomy under `users/<user>/log`

Recommended migration path for tasks:

1. Define the canonical shared task data root:
   - `~/.clara/task-data`
   - avoid overloading `~/.clara/tasks`, because that already means task
     definitions.
2. Use the explicit `~/.clara/task-data` path in task markdown for now. Do not
   introduce environment-variable configuration for task paths.
3. Update finance task markdown to use the shared task data root.
4. Replace the `~/.clara/users` safety checks with a check against the shared
   task data root.
5. Copy/migrate existing live artifacts from:
   - `~/.clara/users/ari/scratchpad/tasks`
   - to the new shared task data root.
6. Keep old task run history as history; only new runs need the global path.
7. Rework `soul-update`, `chat-memory-review`, and `log` separately because
   they involve per-human chat/session input, not just task output paths.

## Filesystem Migration Notes

The code migration is not enough. Some existing live files under `~/.clara`
need to move or be copied so Clara does not start from an empty global state.

Status: copy-first filesystem migration performed.

### Move/Copy To Shared Clara State

Finance task artifacts currently under:

- `~/.clara/users/ari/scratchpad/tasks`

should move/copy to the new shared task data root once that root is chosen,
for example:

- `~/.clara/task-data`

Expected migration contents:

- `securities-universe.json`
- `macro-buckets.json`
- `macro-buckets.skipped.json`
- `analyze-security/`
  - security reports
  - security summaries
  - profile sidecars
  - current `.work` folders if we want resumability/debug continuity
- `analyze-macro/`
  - macro reports
  - current `.work` folders if we want resumability/debug continuity
- `rate-portfolio/`
  - `ratings.raw.json`
  - `ratings.json`
  - `latest.json`
- `rate-security/`
  - per-symbol evidence packs, analyses, raw ratings, canonical ratings

This should be a copy-first migration, not a destructive move:

1. stop Clara/scheduler or otherwise ensure tasks are not writing;
2. create a timestamped backup of `~/.clara/users/ari/scratchpad/tasks`;
3. copy with metadata preserved into the chosen shared root;
4. point task markdown/runtime at the shared root;
5. run read-only checks comparing file counts, sizes, and key files;
6. only later delete/archive the old per-user copy after several successful runs.

Migration performed:

- copied from `~/.clara/users/ari/scratchpad/tasks`
- copied to `~/.clara/task-data`
- source files: `1560`
- target files: `1560`
- source size: `14M`
- target size: `14M`
- `securities-universe.json` parsed as `63` entries
- `macro-buckets.json` parsed as `40` entries
- `rate-portfolio/latest.json` parsed successfully
- `analyze-security/BYD.285.AS.summary.md` exists in the shared root

### Keep Per-Human

These should not be blindly moved into shared Clara state:

- `~/.clara/users/<id>/.sessions.sqlite`
- `~/.clara/users/<id>/assets`
- `~/.clara/users/<id>/identity/USER.md`
- per-user profile/PIN records in `~/.clara/shared/users.json`
- per-user UI/user preferences in `~/.clara/users/<id>/settings.json`

These represent human-specific session/history/profile state, not Clara global
state.

### Shared Identity Migration

SOUL files need careful handling:

- live shared file exists: `~/.clara/identity/SOUL.md`
- live Ari file exists: `~/.clara/users/ari/identity/SOUL.md`
- Ari `USER.md` exists: `~/.clara/users/ari/identity/USER.md`
- Dafni `USER.md` was not found in the quick listing

Ari's per-user `SOUL.md` is canonical. Treat Ari's existing space as the source
of truth for Clara state. Dafni does not currently have real Clara data to
migrate.

Migration behavior:

- write/copy canonical SOUL to `~/.clara/identity/SOUL.md`
- keep Ari `USER.md` under Ari
- leave old per-user `SOUL.md` as backup or rename with timestamp, not delete
  immediately
- do not invent Dafni profile content during migration

### Memory DB Migration

Mem0 is not a filesystem move, but it is part of the same state migration:

- live Mem0 rows currently use `user_id='ari'`
- target shared namespace likely `user_id='clara'`
- migrate rows in both:
  - `clara_memories`
  - `clara_memories_entities`

Working memories are in SQLite:

- live `app.sqlite.working_memories.user_id` currently has `ari`
- target should be shared Clara scope, likely `clara`

Both require backups and dry-run counts before mutation.

Concrete mutation targets:

- SQLite `app.sqlite`: update `working_memories.user_id` from `ari` to `clara`
- SQLite `device_settings`: update JSON `memoryStore.mem0.userId` from `ari` to
  `clara`
- PostgreSQL `clara_memories`: update JSON payload `user_id` from `ari` to
  `clara`
- PostgreSQL `clara_memories_entities`: update JSON payload `user_id` from
  `ari` to `clara`

Migration performed:

- SQLite backup:
  `~/.clara/app.sqlite.bak-shared-clara-20260528T060114Z`
- SQLite `working_memories`: `clara=80`
- SQLite `device_settings.memoryStore.mem0.userId`: `clara`
- SQLite `scheduled_tasks.run_as_user_id`: `clara=43`
- PostgreSQL `clara_memories`: updated `21939`; final `clara=21939`
- PostgreSQL `clara_memories_entities`: updated `967`; final `clara=967`
- historical `work_queue` and `task_runs` rows remain historical under `ari`

### User Settings Cleanup Performed

- backed up Dafni settings to:
  `~/.clara/users/dafni/settings.json.bak-remove-stale-device-settings-20260528T062817Z`
- removed stale per-user device settings from Dafni's settings file
- kept only `contextSize`, `workspace`, and `memoryContext`

### Login Verification Performed

- Ari login with default PIN succeeded
- Dafni login with default PIN succeeded
- each authenticated session returned its own `activeUserId`

### Identity Migration Performed

- copied Ari canonical SOUL from `~/.clara/users/ari/identity/SOUL.md`
- wrote shared SOUL to `~/.clara/identity/SOUL.md`
- kept the old shared SOUL as a timestamped backup
- shared and Ari SOUL SHA256 after copy:
  `ecd99bacdce01b8b55c08a31681010442fab034fd61784481b0fb5cc026a6ba4`

### Task Definition Files

Task definition files themselves are already global-ish:

- core definitions in repo `data/tasks`
- overlay definitions in `~/.clara/tasks`

Do not confuse task definitions with task artifacts:

- `~/.clara/tasks` = task markdown definitions
- new shared task data root should not be named `~/.clara/tasks`

If overlay task markdown is changed during implementation, it should be deployed
as task definitions, not mixed into the artifact migration.

### Scratchpads

Current per-user scratchpad tree:

- `~/.clara/users/<id>/scratchpad`

Proposed split:

- task/generated artifacts move to shared task data root
- transient per-human scratchpad can remain under each user if still useful
- cleanup task must know both places if both continue to exist

### Legacy Root Session DB

Live Pi has:

- `~/.clara/.sessions.sqlite`

Current code uses per-user session DBs, not this root file. Do not route new
global tasks to this DB accidentally. It should be inspected separately before
any cleanup, but it is not the target for shared Clara state.

### Validation After Filesystem Migration

Minimum checks after copying task artifacts:

- same or greater file count in new shared task data root
- same total size within expected copy differences
- `securities-universe.json` parses as array
- `macro-buckets.json` parses as array
- known security summary exists, for example `BYD.285.AS.summary.md`
- `rate-portfolio/latest.json` exists and parses
- schedule-next-security-analysis sees the existing summaries instead of
  requeueing everything as missing
- schedule-next-macro-analysis sees existing macro reports
- rate-portfolio can compile summaries from the new root
