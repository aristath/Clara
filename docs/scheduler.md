# Scheduler

The scheduler runs workflows on a cron schedule. It's managed by `src/lib/server/scheduler.ts` and uses `node-cron` for cron expression parsing and execution.

The scheduler uses the global app database at `~/.assistant/app.sqlite`, implemented by `src/lib/server/app-db.ts`. This DB is shared across users because the device has one local GPU/LLM execution budget. It holds schedule policy, task state, and queued workflow work without pretending those are per-user resources.

## How It Works

### Lifecycle

1. **Startup:** `ensureWorkflowSchedulerStarted()` is called on the first API request that needs workflows
2. **Recovery:** Claimed/running scheduled work left behind by a process restart is marked as failed.
3. **Sync:** `syncWorkflowScheduler()` scans all workflows, creates cron tasks for enabled ones with schedules, mirrors cron and loose schedule tasks into `app.sqlite`, and disables tasks for workflows that are no longer scheduled.
4. **Ongoing:** Every API request triggers another sync to pick up new/changed workflows.
5. **Loose evaluation:** A one-minute timer evaluates `schedulePolicy.staleAfterSeconds` tasks and queues eligible work according to the task policy.

### Task Management

- Active cron tasks are stored in a `Map<string, TaskEntry>` keyed by workflow ID.
- Each task entry holds the `ScheduledTask`, its schedule string, and the app DB task ID.
- The `running` Set tracks currently executing scheduled workflows.
- Cron triggers enqueue a `work_queue` row instead of directly running the workflow.
- The queue pump claims and runs one scheduled workflow at a time, giving scheduled workflows device-wide execution awareness.
- Loose schedules use `schedulePolicy.staleAfterSeconds` to enqueue workflows whose last successful run is older than the configured interval.
- Tasks are stopped and destroyed when a workflow is disabled, deleted, or has its schedule changed.

The global app DB includes scheduler tables:

- `scheduled_tasks` stores a workflow ID, run-as user, trigger JSON, policy JSON, and enabled flag.
- `scheduled_task_state` stores runtime state such as idle/running/backoff, last run timestamps, next eligibility, failure count, and last error.
- `work_queue` stores eligible workflow work items ordered by eligibility time, priority, and creation time.

Workflow JSON files remain the source of truth for workflow definitions for now. The `workflow_definitions` table exists as a migration target for future user-defined workflow storage.

### Concurrency Guard

A single scheduled workflow cannot have multiple queued/running work items. If a scheduled trigger fires while that workflow already has active work:

```
Scheduled workflow <id> skipped because a queued or running work item already exists
```

Only one scheduled workflow is pumped at a time. Manual workflow runs are still handled by the manual run endpoint's own in-memory guard.

The scheduler also tracks active chat and manual workflow execution in-process. `runWhen: "idle"` loose tasks are not queued while chat, manual workflows, or scheduled workflows are active. `runWhen: "immediate"` tasks may be queued while work is active, but the queue pump still waits for the shared runtime to become idle before starting them.

Producer workflows can also enqueue worker workflows with `enqueue_workflow`. These queued worker jobs carry `inputs_json`, an optional title, and an optional `dedupe_key` in `work_queue`. Worker workflows do not need to be enabled or scheduled; the queue runner only requires that the workflow still exists when the item is claimed.

Deterministic workflow producers can enqueue the same queued worker jobs by posting JSON to `POST /api/scheduler`. This is the preferred path for shell/script steps that already have a list of jobs, because it avoids making an LLM perform repetitive queue tool calls.

## Loose Schedules

Workflows can define an optional policy:

```json
{
  "enabled": true,
  "schedule": null,
  "schedulePolicy": {
    "staleAfterSeconds": 43200,
    "runWhen": "idle",
    "priority": 0
  }
}
```

This means: if the workflow has not succeeded in the last 12 hours, queue it when the local runtime is idle. Snake-case aliases are accepted for hand-edited workflow JSON: `schedule_policy`, `stale_after_seconds`, and `run_when`.

Failed loose runs use exponential backoff capped at one hour before becoming eligible again.

## Scheduled Workflow Execution

When a cron trigger fires:

1. Check if the workflow already has queued/claimed/running work.
2. Insert a `work_queue` row and mark `scheduled_task_state.status` as `queued`.
3. The queue pump claims the next eligible work item when no scheduled workflow is running.
4. Mark the work item and task state as `running`.
5. Load the workflow and run-as user's settings.
6. Verify the workflow is still enabled and still matches the task trigger.
7. Verify a default model is configured.
8. Start a run log and execute the workflow via `executeWorkflow()`.
9. Mark the work item and task state as done or error.
10. Fire the post-run hook (if configured and not the same workflow).
11. Pump the next queued work item, if any.

Queued worker items follow the same execution path, but they pass their stored `inputs_json` into `executeWorkflow()` as initial workflow outputs. This lets a worker reference values such as `{{symbol.output}}` or `{{name.output}}`.

### Error Handling

- Step errors within a workflow are logged but don't stop execution
- Workflow crashes (unhandled exceptions) are caught and logged
- The post-run hook runs best-effort — errors are logged but don't propagate

## Post-Run Hooks

A post-run hook is a workflow that runs automatically after every scheduled workflow completes.

### Configuration

Set in `settings.json`:

```json
{
  "postRunHook": { "workflowId": "post-run-retrospective" }
}
```

### Behavior

- Runs immediately after the source workflow finishes (via `setImmediate`)
- Is passed the trigger run's ID as the `run_id` initial output
- Errors are logged but never propagate — the hook is best-effort
- Does not run if the hook workflow ID matches the source workflow ID (prevents loops)
- Does not run if the hook workflow doesn't exist (silent no-op)

### Use Cases

- Retrospective analysis of workflow runs
- Notification sending
- Log aggregation
- Cleanup tasks

## Cron Schedules

Workflows use standard cron expressions with 5 fields:

```
┌───────────── minute (0 - 59)
│ ┌───────────── hour (0 - 23)
│ │ ┌───────────── day of the month (1 - 31)
│ │ │ ┌───────────── month (1 - 12)
│ │ │ │ ┌───────────── day of the week (0 - 7) (0 and 7 are Sunday)
│ │ │ │ │
* * * * *
```

Examples:
- `*/5 * * * *` — Every 5 minutes
- `0 * * * *` — Every hour at minute 0
- `0 9 * * 1-5` — Weekdays at 9 AM
- `0 0 * * 0` — Sundays at midnight

Validation is done via `cron.validate()` during workflow creation/editing.

## Scheduler API

The scheduler is triggered from API routes:

| Route | Method | Action |
|---|---|---|
| `/api/workflows` | GET/POST | Calls `ensureWorkflowSchedulerStarted()` |
| `/api/workflows/<id>` | PUT/DELETE | Calls `syncWorkflowScheduler()` after changes |
| `/api/scheduler` | GET | Returns a read-only snapshot of app DB scheduler tasks, task state, queue items, and runtime busy state |
| `/api/scheduler` | POST | Enqueues one or more queued workflow work items and wakes the scheduler pump |

The scheduler is **lazy** — it doesn't start until the first workflow API request. This avoids spawning MCP servers and reading files on startup if the app is only used for chat.

## Data Types

```typescript
interface TaskEntry {
  task: ScheduledTask
  schedule: string
  taskId: string
}
```

## Known Issues

- The scheduler syncs on every API request, which can be expensive if there are many workflows
- Concurrent sync calls are deduplicated via a `syncing` promise (only one sync runs at a time)
- MCP servers are reconnected on every sync if the configuration changed
