# Date and Time Format Audit - 2026-05-12

This audit lists every date/time/duration family I found in the live checkout, excluding generated lockfiles and Clara image assets. Tests were used as confirmation when useful, but the inventory below is centered on runtime code, docs, saved task definitions, scripts, and clients.

## Format Families

| Family | Shape | Time zone semantics | Main places |
|---|---:|---|---|
| Epoch milliseconds | `1714464000000` | Absolute Unix time, no display timezone until formatted | SQLite columns, JSON APIs, scheduler, chat/session state, URL cache, memory projection |
| Local canonical date-time | `2026-05-12 11:30:00` | Assistant-local time by app contract | LLM system prompts, autonomy prompt, working-memory text, previous-chat snippets, memory-review transcripts, memory panel, diagnostics, runs panel, MAGI panel |
| ISO 8601 UTC string | `2026-05-12T08:30:00.000Z` | UTC because `Date.prototype.toISOString()` always emits `Z` | Dependency/storage boundaries such as Mem0 payload fields, run logs, activity event `ts`, scratchpad queues, research notes |
| Browser locale date-time | `new Date(ms).toLocaleString()` | Browser/user locale and browser timezone, format not pinned | Replaced in the main app UI by local canonical date-time. |
| Browser locale time only | `new Date(ms).toLocaleTimeString()` | Browser/user locale and browser timezone, date omitted | Replaced in the main app UI by local canonical date-time. |
| Five-field cron | `"17 */3 * * *"` | Interpreted by `node-cron`; no timezone option is passed, so this is process local time | Task metadata, scheduler registrations, schedule editor |
| Duration in milliseconds | `timeoutMs`, `heartbeatMs`, `*_MS` constants | Relative duration, no timezone | memory lookup timeout, URL cache timeouts, heartbeats, debounce/polling, process timers |
| Duration in seconds | `timeout: 900`, `staleAfterSeconds: 43200`, `lease_seconds` | Relative duration, no timezone | task steps, shell tool, stale schedules, scratchpad leases |
| Duration in days | `pastDays: 7`, `futureDays: 7` | Relative day windows converted to `24 * 60 * 60 * 1000` | working-memory context window |
| Unix seconds | `date +%s`, `stat -c %Y` | Shell-local epoch seconds | `data/tasks/soul-update.md` verification step |
| Compact local filename stamp | `YYYYMMDD-HHMMSS` | Local clock, no timezone in the string | `scripts/imagegen.py`, `data/tasks/soul-update.md` backup filename |
| Monotonic seconds | `time.monotonic()` float | Process monotonic clock, not wall time | Unicorn HAT status/TTL rendering |
| Activity sequence | `since=42` | Not a timestamp; monotonically increasing sequence id | activity SSE reconnect and Unicorn client |

## Durable Storage

### User profile SQLite: `~/.assistant/users/<user-id>/.sessions.sqlite`

Defined in `src/lib/server/core/user-db.ts`.

All timestamp columns here are `INTEGER` epoch milliseconds from `Date.now()` unless marked otherwise:

| Table | Fields | Producers/consumers | Notes |
|---|---|---|---|
| `sessions` | `created_at`, `updated_at`, `archived_at` | `createChatSession`, `updateChatSession`, `replaceChatMessages`, `appendChatMessage`, Telegram bridge | API returns snake_case epoch-ms fields directly. |
| `messages` | `created_at` | chat append/replace, assistant streaming placeholder, Telegram bridge | Multiple replacement messages receive the same `created_at` value in `replaceChatMessages`. |
| `assets` | `created_at` | `saveAssetBuffer` | Converted to API field `createdAt` in `assetFromRow`. |
| `reactions` | `created_at` | `setMessageReaction`, Telegram task SQL reads it | Epoch ms, not exposed in the current reaction API response. |
| `message_embeddings` | `created_at` | `indexRecentMessages`, `scripts/index-chat-embeddings.mjs` | Rewritten when an embedding is refreshed. |
| `chat_memory_reviews` | `reviewed_at` | `markChatMemoryReviewed` | Epoch ms review cursor. |
| `chat_run_records` | `created_at`, `updated_at` | `chat-run-history.ts` | API converts to camelCase `createdAt`/`updatedAt`. |
| `chat_run_events` | `created_at` | `appendChatRunEvent` | API converts to camelCase `createdAt`. |

### Device SQLite: `~/.assistant/app.sqlite`

Defined in `src/lib/server/core/app-db/schema.ts`.

All timestamp columns are `INTEGER` epoch milliseconds from `Date.now()`:

| Table | Fields | Producers/consumers | Notes |
|---|---|---|---|
| `app_settings` | `updated_at` | `settings-store.ts` | Epoch ms. |
| `scheduled_tasks` | `created_at`, `updated_at` | `scheduled-tasks-store.ts`, scheduler sync | `trigger_json` may contain cron strings or stale seconds. |
| `scheduled_task_state` | `last_started_at`, `last_finished_at`, `last_success_at`, `next_eligible_at`, `updated_at` | `scheduler-state.ts`, scheduler observability | Epoch ms. Backoff and stale eligibility are computed by adding ms. |
| `work_queue` | `eligible_at`, `claimed_at`, `started_at`, `finished_at`, `created_at`, `updated_at` | `work-queue-store.ts`, `queue.ts`, scheduler | API accepts `eligibleAt` or `eligible_at` as numeric epoch seconds or milliseconds, then stores epoch ms. |
| `task_runs` | `created_at`, `started_at`, `completed_at`, `updated_at` | `task-runs-store.ts`, task runner, manual run API | API converts to camelCase in runs view. |
| `task_run_steps` | `started_at`, `completed_at`, `updated_at` | task runner step state | Step timeout itself is stored separately as `timeout_seconds`. |
| `task_run_events` | `created_at` | task runner events | Event payload usually has no timestamp inside; the row timestamp is authoritative. |
| `url_cache` | `created_at`, `last_accessed` | `url-cache.ts`, `read_url` tool | Epoch ms. Cache age/idle pruning is based on ms constants. |
| `working_memories` | `event_at`, `created_at`, `updated_at` | `working-memory-store.ts` | `event_at` is normalized to epoch ms. The tool path asks for local canonical datetime and accepts legacy ISO at the boundary. |

## API Contracts

| Endpoint/tool | Field format | Location | Notes |
|---|---|---|---|
| `GET /api/sessions` | `created_at`, `updated_at`, `archived_at`: epoch ms | `src/routes/api/sessions/+server.ts`, `sessions.ts` | Snake_case DB fields are returned as-is. |
| `GET /api/sessions/<id>/messages` | `created_at`: epoch ms | `src/routes/api/sessions/[id]/messages/+server.ts` | TUI expects `int64 created_at`. |
| `POST /api/sessions/<id>/messages` | response `{ id, created_at }` epoch ms | `appendChatMessage` | The client does not currently display it. |
| `GET /api/assets?limit=...` | `createdAt`: epoch ms | `src/lib/server/chat/assets.ts` | CamelCase conversion from DB. |
| `GET /api/runs` | `createdAt`, `updatedAt`: epoch ms | `src/routes/api/runs/+server.ts`, `runs-view.ts` | Used for sorting and display. |
| `GET /api/runs/<id>` | run/event `createdAt`, `updatedAt`: epoch ms | `src/routes/api/runs/[id]/+server.ts` | Task steps include `startedAt`, `completedAt`, `updatedAt` epoch ms. |
| `GET /api/scheduler` | `now`, task fields, queue fields: epoch ms plus relative ms | `src/lib/server/scheduling/observability.ts` | Adds `ageMs`, `eligibleInMs`, `nextEligibleInMs` as relative milliseconds. |
| `POST /api/scheduler` | accepts `eligibleAt`/`eligible_at`: numeric epoch seconds or ms | `src/routes/api/scheduler/+server.ts` | Strings are coerced with `Number(...)`, normalized to epoch ms, then stored. |
| `GET /api/diagnostics` | `now`: epoch ms, `uptimeSeconds`: seconds | `src/routes/api/diagnostics/+server.ts` | UI formats `now` locally. |
| `/api/activity/stream` SSE comments | `: connected <epoch-ms>`, `: heartbeat <epoch-ms>` | `src/routes/api/activity/stream/+server.ts` | Comments only; structured activity events are separate JSON payloads. |
| Activity event JSON | envelope `ts`: ISO UTC; event may include epoch ms fields | `src/lib/server/observability/activity.ts` | `system.heartbeat` event includes numeric `startedAt`, `now`, `heartbeatMs`. |
| `remember_working_memory` tool | input `event_at`: local `YYYY-MM-DD HH:mm:ss`; stored as epoch ms; context emits local canonical date-time | `src/lib/server/tools/memory.ts`, `working-memory.ts` | Legacy ISO is accepted at the code boundary for compatibility, but not advertised to Clara. |
| `read_url` tool | data `created_at`, `last_accessed`: epoch ms | `src/lib/server/tools/content.ts` | The text output does not print those times. |
| `save_research_note` tool | `createdAt`: ISO UTC string | `src/lib/server/tools/research.ts` | Source `date` fields are free strings supplied by caller. |
| Scratchpad queue tools | `created_at`, `updated_at`, `claimed_at`, `lease_until`, `completed_at`: ISO UTC strings | `src/lib/server/scratchpad/queue.ts` | Lease expiry is parsed with `Date.parse`. |
| Scratchpad list | `updated_at`: ISO UTC string from file mtime | `src/lib/server/scratchpad/files.ts` | Uses `info.mtime.toISOString()`. |

## Prompts and LLM Context

| Surface | Format | Location | User-visible risk |
|---|---|---|---|
| Chat system prompt | `Today's date and time is YYYY-MM-DD HH:mm:ss.` | `src/lib/server/chat/context.ts` | Assistant-local canonical date-time. |
| Generic tool loop system prompt | same local canonical prefix | `src/lib/server/llm/tool-loop.ts` | Same behavior for task/tool-loop turns. |
| Autonomy prompt | `Current time: YYYY-MM-DD HH:mm:ss` | `src/lib/server/autonomy/service.ts` | Assistant-local canonical date-time. |
| Previous-chat search context | `YYYY-MM-DD HH:mm:ss` | `src/lib/server/chat/search.ts` | Prior snippets are labeled with local canonical date-time. |
| Chat memory review transcript | `[message_id YYYY-MM-DD HH:mm:ss role] text` | `src/lib/server/chat/memory-review.ts` | Local canonical date-time in transcript passed to review task. |
| Working memory context | `event_at=YYYY-MM-DD HH:mm:ss` | `src/lib/server/memory/working-memory.ts` | `event_at` is stored as epoch ms but shown to the model as local canonical date-time. |
| Working memory metadata | `event_at`: ISO UTC string | `src/lib/server/memory/working-memory.ts` | Metadata and app DB use different representations for the same event time. |

## UI Display Formats

These are app-rendered with the shared local canonical formatter unless marked otherwise.

| UI place | Format call | Location | Notes |
|---|---|---|---|
| Memory list and detail timestamps | `YYYY-MM-DD HH:mm:ss` | `src/lib/memory-view.ts`, used by `MemoryPanel.svelte` and `MemoryDetail.svelte` | Shared local canonical formatter. |
| Diagnostics service timestamp | `YYYY-MM-DD HH:mm:ss` | `src/lib/components/DiagnosticsPanel.svelte` | Shared local canonical formatter. |
| Diagnostics scheduler timestamp | `YYYY-MM-DD HH:mm:ss` | `src/lib/components/DiagnosticsPanel.svelte` | Date included. |
| Runs list updated time | `YYYY-MM-DD HH:mm:ss` | `src/lib/components/RunsPanel.svelte` | Date included. |
| MAGI output timestamp | `YYYY-MM-DD HH:mm:ss` | `src/lib/components/MagiPanel.svelte`, `task-run-view.ts` | Source timestamp is generated client-side in local canonical format. |
| Schedule editor cron description | custom AM/PM text such as `at 9:00 AM` | `src/lib/components/ScheduleEditor.svelte` | Human label assumes local interpretation but does not name timezone. |
| Diagnostics relative age | custom `s/m/h` strings | `src/lib/components/DiagnosticsPanel.svelte` | `nextEligibleInMs`, `eligibleInMs`, and `ageMs` are relative ms converted to rounded seconds/minutes/hours. |

## Scheduling, Tasks, and Durations

| Concept | Format | Location | Notes |
|---|---|---|---|
| Task cron schedule | five-field cron string | `data/tasks/*.md`, `tasks/validation.ts`, `scheduler-sync.ts` | Validated with `cron.validate`, registered with `cron.schedule(schedule, onTick)` without timezone options. |
| Saved schedules | examples: `0 3 * * *`, `17 */3 * * *`, `0 * * * *`, `null` | `data/tasks/*.md` | `null` disables cron. |
| Stale/interval policy | integer seconds, `staleAfterSeconds` | `tasks.md`, `ScheduleEditor.svelte`, `scheduler-state.ts` | Converted to milliseconds for eligibility. |
| Step timeout | integer seconds, `timeout` | task Markdown, `tasks/validation.ts`, `step-control.ts` | Clamped to `0..3600`; `0` means no timeout. |
| Shell tool timeout | seconds in tool API, default `30` | `src/lib/server/tools/shell.ts` | Converted to ms for Node `exec` timeout. |
| Shell step timeout | seconds from task step config | `src/lib/server/integrations/shell.ts` | Converted to ms; error says `timed out after Ns`. |
| Memory context timeout | milliseconds, default `1800` | `settings-form.ts`, `memory/context.ts`, `embeddings.ts` | UI label/value is `timeoutMs`; clamped in multiple places. |
| URL summary timeout | milliseconds, default `5 * 60 * 1000` | `content/summarizer.ts`, `url-summary.ts` | Error message reports seconds. |
| URL cache max age/idle | milliseconds, `90d` and `30d` constants | `content/url-cache.ts` | Stored times are epoch ms. |
| In-flight URL stale/wait | milliseconds, default `15 * 60 * 1000` | `content/url-cache.ts` | Wait error reports seconds. |
| Agent recent-chat busy window | milliseconds, `10 * 60 * 1000` | `core/agent-busy.ts` | Based on latest message `created_at`. |
| Activity heartbeat | milliseconds, default `5000`, minimum `1000` | `observability/activity.ts`, `docs/configuration.md` | Structured event includes `heartbeatMs`. |
| Autonomy interval | milliseconds, default `5 * 60_000`, env `ASSISTANT_AUTONOMY_INTERVAL_MS` | `autonomy/service.ts` | Minimum `1000`. |
| Scratchpad queue lease | seconds input, default `3600`, max `86400` | `scratchpad/constants.ts`, `tools/scratchpad.ts`, `scratchpad/queue.ts` | Stored as ISO UTC `lease_until`. |
| Hardware token/status TTL | monotonic seconds floats | `hardware/unicorn_status_daemon.py` | Not wall-clock time; only for rendering/freshness. |
| TUI retry and HTTP timeout | Go `time.Duration`, seconds | `clients/tui/main.go`, `clients/tui/api.go` | Does not format date/time values. |

## Scripts, Filenames, and Shell Snippets

| Place | Format | Notes |
|---|---|---|
| `scripts/imagegen.py` | `datetime.now().strftime("%Y%m%d-%H%M%S")` | Local time filename prefix, no timezone. |
| `data/tasks/soul-update.md` backup | `date +%Y%m%d-%H%M%S` | Shell local time filename suffix, no timezone. |
| `data/tasks/soul-update.md` mtime check | `date +%s` and `stat -c %Y` | Unix epoch seconds, compares age under 120 seconds. |
| `src/lib/server/integrations/browser.ts` screenshots | `browser-${Date.now()}.png` | Filename contains epoch ms. |
| `src/lib/server/tasks/durable-run-state.ts` temp files | `.tmp.<pid>.<Date.now()>` | Filename contains epoch ms. |
| `src/lib/server/scratchpad/utils.ts` temp files | `.<pid>.<Date.now()>.<uuid>.tmp` | Filename contains epoch ms. |
| `src/lib/client-id.ts` fallback ids | `${Date.now().toString(36)}` | Timestamp is base36 epoch ms, only used when UUID APIs are unavailable. |
| `src/lib/server/llm/xml-tool-calls.ts` ids | `xml-${Date.now()}-${counter}` | Timestamp is epoch ms in an internal id. |
| `scripts/index-chat-embeddings.mjs` | `created_at` epoch ms | Mirrors runtime message embedding schema. |

## Memory Adapter Specifics

| Area | Format | Location | Notes |
|---|---|---|---|
| Mem0 returned records | `createdAt`, `updatedAt` strings parsed with `Date.parse` -> epoch ms | `src/lib/server/memory/mem0.ts`, `mem0/utils.ts` | If Mem0 returns non-ISO parseable strings, JS may still accept them. |
| Pgvector inspector stats | cutoff ISO UTC string | `src/lib/server/memory/mem0/pgvector-inspector.ts` | Compares `payload->>'createdAt'` lexically against ISO text. This is safe only if stored values are consistently ISO-like. |
| Pgvector reinforce | `last_seen_at` and `updatedAt` ISO UTC string | `pgvector-inspector.ts` | Stored in JSONB payload as strings. |
| Memory API/UI | `created_at`, `updated_at`, `last_seen_at` epoch ms or null | `src/lib/memory-view.ts`, memory routes | Displayed via browser-local `toLocaleString`. |
| Working memory app table | `event_at` epoch ms | `working_memories` table | Model context converts it back to local canonical date-time. |

## Docs and Declared Contracts

| Document | Contract stated |
|---|---|
| `docs/chat.md` | `created_at` is described as unix timestamp using `Date.now()`. Strictly, this is Unix epoch milliseconds, not Unix seconds. |
| `docs/autonomy.md` | `remember_working_memory` asks Clara for local canonical datetime and stores epoch milliseconds in SQLite. |
| `docs/run-logging.md` | Run log entries record ISO timestamps. |
| `docs/scheduler.md` | Tasks use five-field cron expressions; queue stores eligibility timestamp. |
| `docs/tasks.md` | `schedule` is five-field cron; `staleAfterSeconds` and `timeout` are seconds. |
| `docs/configuration.md` | `ASSISTANT_AUTONOMY_INTERVAL_MS`, `ACTIVITY_HEARTBEAT_MS`, and `memoryContext.timeoutMs` are milliseconds; working-memory windows are days. |
| `docs/tools.md` | `remember_working_memory` records `event_at`; shell/content tool docs describe timeout/cache durations. |

## Likely Problem Areas

1. The model-facing current-time prompts now use local canonical date-time. The remaining timezone assumption lives in app context/identity rather than each timestamp value.
2. Cron schedules are process-local by default, while prompt context is UTC and UI schedule descriptions do not name timezone. A user can see "9 AM" in the UI while the model thinks in UTC unless explicitly told otherwise.
3. The main UI timestamp renderers now use the shared local canonical formatter. Any remaining browser locale formatting should be treated as drift.
4. The codebase has both epoch-ms numeric fields and ISO string fields with the same semantic names (`createdAt`, `updatedAt`, `event_at`) depending on subsystem. Crossing app DB, Mem0, scratchpad, and model context requires care.
5. `Date.parse` still appears at dependency/storage boundaries such as Mem0 conversion and scratchpad lease parsing. The model-facing working-memory tool now uses a strict local parser, with legacy ISO accepted only as compatibility input.
6. `docs/chat.md` says "unix timestamp (`Date.now()`)" for `created_at`. That wording is ambiguous because many people read "Unix timestamp" as seconds, but this app stores milliseconds.
7. Compact filename timestamps (`YYYYMMDD-HHMMSS`) are local time with no timezone. They are okay for filenames, but not safe as interoperable timestamps.

## Short Version

The app's durable internal clock is mostly epoch milliseconds. The model-facing and main UI clock is local canonical `YYYY-MM-DD HH:mm:ss`. Dependency/storage boundaries may still use ISO when that is the safer native contract. The scheduler clock is server-local cron plus epoch-ms queue state.
