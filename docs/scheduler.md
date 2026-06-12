# Scheduler

The scheduler runs tasks through a device-wide queue. It supports exact cron schedules and looser stale-after policies for work that should run only when the agent is idle.

Implementation: `src/lib/server/scheduling/scheduler.ts`

State database: `~/.clara/app.sqlite` through `src/lib/server/core/app-db/`

## Why Device-Wide

The app may have many users, but the Raspberry Pi and local LLM/GPU runtime are shared. Scheduling is therefore app-level, not user-level.

## Lifecycle

1. `ensureSchedulerStarted()` runs lazily from task and scheduler routes.
2. Interrupted claimed/running work is returned to the queue on startup.
3. `syncScheduler()` mirrors enabled task definitions into `scheduled_tasks`.
4. Cron triggers enqueue work items instead of running tasks inline.
5. A one-minute timer evaluates `schedulePolicy.staleAfterSeconds`.
6. Manual starts, cron ticks, stale-after policies, and tool/API enqueues all create work items.
7. The queue pump claims and runs one work item at a time.

## Data Model

| Table                  | Purpose                                                              |
| ---------------------- | -------------------------------------------------------------------- |
| `scheduled_tasks`      | One row per cron/stale schedule or internal queue source             |
| `scheduled_task_state` | Last run status, timestamps, failure count, next eligibility         |
| `work_queue`           | Queued, claimed, running, done, and failed task work                 |
| `task_runs`            | Durable run summary, task content hash, inputs, current step, result |
| `task_run_steps`       | Durable per-step status, including loop iteration instances          |
| `task_run_events`      | Durable structural execution events used for history and resume      |

`scheduled_tasks.id` is a source id such as `task:research:cron`, `task:research:stale`, `task:research:queue`, or `task:research:manual`. `work_queue.schedule_id` points to that source row. The queue also stores the target `task_id`, run-as user, string inputs, optional title, optional dedupe key, priority, selected run mode, and eligibility timestamp.

## Cron Schedules

Tasks use five-field cron expressions:

```text
* * * * *
```

Examples:

- `0 9 * * *` - every day at 09:00
- `*/15 * * * *` - every 15 minutes
- `0 0 * * 0` - every Sunday at midnight

Cron expressions are validated when task definitions are saved. The runtime
registers them with `node-cron` without a timezone option, so they are
interpreted in the app process's local timezone. Queue eligibility and run
history use epoch milliseconds.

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

This means: if the task has not succeeded in the last 12 hours, queue it when the agent is idle. `runWhen: "immediate"` may queue while the agent is busy.

Failed stale-after runs use exponential backoff capped at one hour.

## Concurrency

- A task cannot have more than one queued, claimed, or running work item at a time, regardless of whether it came from manual start, cron, stale-after, or the enqueue API.
- A task cannot start while another instance of the same task id is already running.
- The pump runs one task at a time, regardless of chat activity.
- Manual task starts use the same durable work queue as scheduled work.
- Manual and scheduled task runs share the active-run guard's abort controller, so the Runs UI can stop either kind of active task.
- `agent-busy.ts` is the central definition of agent busy state.
- Active chat LLM calls and active task LLM calls mark the agent busy.
- Any chat message written in the last 10 minutes keeps the agent busy, across all local user profiles.
- Shell tasks do not mark the agent busy and can run immediately.
- Prompt, MAGI, condition, and LLM-backed until-condition evaluations wait for the agent to become idle before calling the LLM. Deterministic `until` stop checks do not call the LLM.
- Step timeouts pause while a step is waiting for agent idle and resume once the LLM work starts.
- When active LLM work finishes, it wakes the scheduler so eligible work can continue promptly.
- Durable step history stores loop iterations as separate step instances, using ids such as `article-loop[42]/read-article`, so large looped tasks do not overwrite progress for repeated child steps.

## Reboot Resume

Startup recovery requeues work items that were claimed or running when the app stopped. The matching task run is also returned to `queued` when its work item is still queued.

When that work item is claimed again, the scheduler compares the stored task content hash with the current Markdown definition. If the task changed, the run fails instead of guessing how to resume. If the hash matches, the runner rebuilds prior step outputs from succeeded `node:complete` events and skips those completed step instances.

Unfinished, waiting, or interrupted steps run again only when their resume policy allows it. Interrupted steps marked `resumePolicy: "non_resumable"` fail the resumed run before the executor reruns the step. Steps that mutate persistent or external state should be idempotent or carry an `idempotencyKey`; otherwise mark them non-resumable.

A succeeded step without a durable output event is treated as non-resumable and fails the run. That is intentional: rerunning a step that the database says already succeeded could duplicate external side effects.

## Enqueue API

`POST /api/scheduler` queues work directly:

```json
{
  "task": "research-security",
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
  "postRunHook": { "taskId": "soul-update" }
}
```

The hook scans the source run's filesystem logs and queues one normal task work
item per completed step. Each item receives `run_id`, `step_id`, `step_label`,
`step_path`, and `step_log_path` inputs. It does not run if it points to the
same task as the completed run, and hook enqueue failures are logged without
failing the source run.
