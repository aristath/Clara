# Tasks and Pipelines

Tasks and pipelines are the automation model. A task describes one reusable unit of work. A pipeline chains tasks together and decides when or how each task runs.

Core definitions live in repo JSON:

```text
data/tasks/<task-id>.json
data/pipelines/<pipeline-id>.json
```

User-created definitions live in `~/.assistant/app.sqlite`. Core definitions are read-only from the app UI; edit them in the repo.

## Task Definition

```json
{
  "id": "summarize-article",
  "name": "Summarize Article",
  "description": "Summarize one article into durable research notes.",
  "type": "prompt",
  "timeout": 600,
  "config": {
    "prompt": "Summarize {{article.output}} as JSON.",
    "outputType": "json"
  }
}
```

| Field | Description |
|---|---|
| `id` | Stable lowercase id using letters, numbers, dots, underscores, or dashes |
| `name` | Human-readable name shown in the UI |
| `description` | Optional description of what the task does |
| `type` | `prompt`, `magi`, or `shell` |
| `timeout` | Step wall-clock limit in seconds. `0` means no limit. Values clamp to `0`-`3600` |
| `config` | Task-specific prompt or shell command fields |

Prompt and MAGI tasks use:

```json
{
  "prompt": "Prompt text with {{step.output}} references.",
  "outputType": "text"
}
```

Shell tasks use:

```json
{
  "command": "node scripts/example.mjs",
  "cwd": "@/"
}
```

## Pipeline Definition

```json
{
  "id": "daily-research-rollup",
  "name": "Daily Research Rollup",
  "description": "Read queued article summaries and produce a daily rollup.",
  "enabled": true,
  "schedule": "0 7 * * *",
  "schedulePolicy": {
    "staleAfterSeconds": 43200,
    "runWhen": "idle",
    "priority": 0
  },
  "steps": [
    {
      "id": "summarize",
      "task": "summarize-article",
      "inputs": {
        "article": "{{claim.output}}"
      },
      "timeout": 900
    }
  ]
}
```

| Field | Description |
|---|---|
| `enabled` | Whether the scheduler may run the pipeline |
| `schedule` | Optional five-field cron expression |
| `schedulePolicy.staleAfterSeconds` | Optional interval-style policy: queue if the last success is older than this |
| `schedulePolicy.runWhen` | `idle` queues only when the agent is idle; `immediate` may queue while busy but still runs through the single queue pump |
| `schedulePolicy.priority` | Higher priority queue items run first |

Pipeline start policy is separate from per-step execution. Shell tasks can run as soon as the pipeline reaches them. Prompt, MAGI, condition, and until-condition evaluations wait for the central agent-idle gate before they call the LLM.

## Step Types

### Task Step

```json
{
  "id": "research",
  "task": "research-security-news",
  "inputs": { "symbol": "EXAMPLE.US" },
  "dependsOn": ["queries"],
  "timeout": 900
}
```

Task steps run a referenced task. `inputs` are injected into template substitution as synthetic previous outputs. `dependsOn` prevents a step from running until referenced steps are complete.

### Loop Step

```json
{
  "id": "for-each-symbol",
  "type": "loop",
  "stepId": "universe",
  "parseAs": "json-array",
  "concurrency": 3,
  "body": [
    { "id": "research-one", "task": "research-security-news" }
  ]
}
```

Loop steps parse another step's output as a JSON array or as lines and run the body once per item. The current item is available to body steps through the loop context.

### Condition Step

```json
{
  "id": "should-store",
  "type": "condition",
  "question": "Does {{summary.output}} contain durable information worth storing?",
  "yes": [{ "id": "store", "task": "store-new-openmemory-memory" }],
  "no": []
}
```

Condition steps ask the model a yes/no question and execute the matching branch.

### Until Step

```json
{
  "id": "drain-queue",
  "type": "until",
  "condition": "No more queue items are available.",
  "maxIterations": 10,
  "body": [{ "id": "claim", "task": "claim-queue-items" }]
}
```

Until steps repeat the body until the condition is met or `maxIterations` is reached.

## Template References

Tasks can reference prior outputs with `{{stepId.output}}`. Initial pipeline inputs are also exposed as outputs, so an enqueued run with `{"symbol":"EXAMPLE.US"}` can reference `{{symbol.output}}`.

## Scratchpad Convention

Pipelines that need durable intermediate state should write under:

```text
~/.assistant/users/<user-id>/scratchpad/pipelines/<pipeline-id>/
```

Use scratchpad queue tools for JSONL queues. They create a simple per-file lock next to the queue file and expire stale locks by file mtime.
