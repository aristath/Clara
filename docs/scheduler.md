# Scheduler

The scheduler runs pipelines through a device-wide queue. It supports exact cron schedules and looser stale-after policies for work that should run only when the local runtime is idle.

Implementation: `src/lib/server/scheduler.ts`

State database: `~/.assistant/app.sqlite` through `src/lib/server/app-db.ts`

## Why Device-Wide

The app may have many users, but the Raspberry Pi and local LLM/GPU runtime are shared. Scheduling is therefore app-level, not user-level. A single queue lets the app know when chat, manual pipeline runs, or scheduled pipeline work are already using the runtime.

## Lifecycle

1. `ensureSchedulerStarted()` runs lazily from pipeline and scheduler routes.
2. Interrupted claimed/running work is recovered as failed on startup.
3. `syncScheduler()` mirrors enabled pipeline definitions into `scheduled_tasks`.
4. Cron triggers enqueue work items instead of running pipelines inline.
5. A one-minute timer evaluates `schedulePolicy.staleAfterSeconds`.
6. The queue pump claims and runs one scheduled work item at a time.

## Data Model

| Table | Purpose |
|---|---|
| `scheduled_tasks` | One row per enabled scheduled pipeline |
| `scheduled_task_state` | Last run status, timestamps, failure count, next eligibility |
| `work_queue` | Queued, claimed, running, done, and failed pipeline work |

The queue stores the target `pipeline_id`, run-as user, string inputs, optional title, optional dedupe key, priority, and eligibility timestamp.

## Cron Schedules

Pipelines use five-field cron expressions:

```text
* * * * *
```

Examples:

- `0 9 * * *` - every day at 09:00
- `*/15 * * * *` - every 15 minutes
- `0 0 * * 0` - every Sunday at midnight

Cron expressions are validated when pipeline definitions are saved.

## Stale-After Policies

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

This means: if the pipeline has not succeeded in the last 12 hours, queue it when the runtime is idle. `runWhen: "immediate"` may queue while the runtime is busy, but execution still waits for the single queue pump.

Failed stale-after runs use exponential backoff capped at one hour.

## Concurrency

- A scheduled pipeline cannot have more than one queued, claimed, or running scheduled work item at a time.
- The pump runs one scheduled work item at a time.
- Manual pipeline runs use their own in-memory guard.
- Chat and manual pipeline runs mark the runtime busy through `runtime-busy.ts`.
- When chat or a manual pipeline finishes, it wakes the scheduler so idle work can start immediately.

## Enqueue API

`POST /api/scheduler` queues work directly:

```json
{
  "pipeline": "research-security",
  "inputs": { "symbol": "EXAMPLE.US" },
  "title": "Research EXAMPLE.US",
  "dedupe_key": "research-security:EXAMPLE.US",
  "priority": 0
}
```

Use this for deterministic fan-out producers that already know the jobs they want to queue.

## Post-Run Hook

Settings can define a best-effort hook:

```json
{
  "postRunHook": { "pipelineId": "post-run-retrospective" }
}
```

The hook receives the source run id as an initial output. It does not run if it points to the same pipeline as the completed run, and hook failures are logged without failing the source run.
