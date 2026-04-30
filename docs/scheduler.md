# Scheduler

The scheduler runs workflows on a cron schedule. It's managed by `src/lib/server/scheduler.ts` and uses `node-cron` for cron expression parsing and execution.

## How It Works

### Lifecycle

1. **Startup:** `ensureWorkflowSchedulerStarted()` is called on the first API request that needs workflows
2. **Sync:** `syncWorkflowScheduler()` scans all workflows, creates cron tasks for enabled ones with schedules, and removes tasks for workflows that are no longer scheduled
3. **Ongoing:** Every API request triggers another sync to pick up new/changed workflows

### Task Management

- Active tasks are stored in a `Map<string, TaskEntry>` keyed by workflow ID
- Each task entry holds the `ScheduledTask` and its schedule string
- The `running` Set tracks currently executing workflows to prevent concurrent runs of the same workflow
- Tasks are stopped and destroyed when a workflow is disabled, deleted, or has its schedule changed

### Concurrency Guard

A single workflow cannot run twice simultaneously. If a scheduled trigger fires while a previous run is still in progress:

```
Scheduled workflow <id> skipped because a run is already in progress
```

## Scheduled Workflow Execution

When a cron trigger fires:

1. Check if the workflow is already running (skip if so)
2. Load the workflow and settings
3. Verify the workflow is enabled and has a schedule
4. Verify a default model is configured
5. Start a run log
6. Execute the workflow via `executeWorkflow()`
7. Log errors but continue execution
8. Mark the run as done or error
9. Fire the post-run hook (if configured and not the same workflow)
10. Remove from the running set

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

The scheduler is **lazy** — it doesn't start until the first workflow API request. This avoids spawning MCP servers and reading files on startup if the app is only used for chat.

## Data Types

```typescript
interface TaskEntry {
  task: ScheduledTask
  schedule: string
}
```

## Known Issues

- The scheduler syncs on every API request, which can be expensive if there are many workflows
- Concurrent sync calls are deduplicated via a `syncing` promise (only one sync runs at a time)
- MCP servers are reconnected on every sync if the configuration changed
