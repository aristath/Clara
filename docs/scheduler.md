# Scheduler

The scheduler runs pipelines through a device-wide queue. It supports exact cron schedules and looser stale-after policies for work that should run only when the agent is idle.

Implementation: `src/lib/server/scheduler.ts`

State database: `~/.assistant/app.sqlite` through `src/lib/server/app-db.ts`

## Why Device-Wide

The app may have many users, but the Raspberry Pi and local LLM/GPU runtime are shared. Scheduling is therefore app-level, not user-level.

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

`scheduled_tasks.id` is a schedule id such as `pipeline:research:cron` or `pipeline:research:stale`. `work_queue.schedule_id` points to that schedule row. The queue also stores the target `pipeline_id`, run-as user, string inputs, optional title, optional dedupe key, priority, and eligibility timestamp.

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

This means: if the pipeline has not succeeded in the last 12 hours, queue it when the agent is idle. `runWhen: "immediate"` may queue while the agent is busy.

Failed stale-after runs use exponential backoff capped at one hour.

## Concurrency

- A scheduled pipeline cannot have more than one queued, claimed, or running scheduled work item at a time.
- A pipeline cannot start while another instance of the same pipeline id is already running, even if one run was started manually and the other was scheduled.
- The pump runs one scheduled pipeline at a time, regardless of chat activity.
- Manual pipeline runs use their own in-memory guard.
- `agent-busy.ts` is the central definition of agent busy state.
- Active chat LLM calls and active pipeline LLM calls mark the agent busy.
- Any chat message written in the last 10 minutes keeps the agent busy, across all local user profiles.
- Shell tasks do not mark the agent busy and can run immediately.
- Prompt, MAGI, condition, and until-condition evaluations wait for the agent to become idle before calling the LLM.
- Step timeouts pause while a step is waiting for agent idle and resume once the LLM work starts.
- When active LLM work finishes, it wakes the scheduler so eligible work can continue promptly.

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
