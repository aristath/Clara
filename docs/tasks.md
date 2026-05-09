# Tasks

Tasks are the runtime model for scheduled automation. Each task is a self-contained Markdown file with metadata, schedule policy, and inline steps. There is no separate reusable step-task registry.

Core definitions live in repo files:

```text
data/tasks/<task-id>.md
```

User-created tasks live in `~/.assistant/tasks/<task-id>.md`. Core definitions are read-only from the app UI; edit them in the repo.

## Task Definition

Task ids come from the Markdown file name. The file starts with frontmatter, then each step starts with an explicit `--- step` metadata block. Text after a step block belongs to that step until the next `--- step` block, so normal Markdown headings inside prompts remain prompt text.

````markdown
---
name: "Daily Research Rollup"
description: "Read queued article summaries and produce a daily rollup."
enabled: true
schedule: "0 7 * * *"
staleAfterSeconds: 43200
runWhen: "idle"
priority: 0
---

--- step
id: "summarize"
type: "prompt"
output: "json"
timeout: 900
---
Summarize {{claim.output}} as JSON.

--- step
id: "persist"
type: "shell"
timeout: 60
cwd: "@/"
---
```bash
mkdir -p @/scratchpad/tasks/daily-research-rollup
printf '%s\n' '{{summarize.output}}' > @/scratchpad/tasks/daily-research-rollup/rollup.json
```
````

| Field | Description |
|---|---|
| `enabled` | Whether the scheduler may run the task |
| `schedule` | Optional five-field cron expression |
| `staleAfterSeconds` | Optional interval-style policy: queue if the last success is older than this |
| `runWhen` | `idle` queues only when the agent is idle; `immediate` may queue while busy but still runs through the single queue pump |
| `priority` | Higher priority queue items run first |

Task start policy is separate from per-step execution. Shell steps can run as soon as the task reaches them. Prompt, MAGI, condition, and until-condition evaluations wait for the central agent-idle gate before they call the LLM.

## Step Types

### Prompt, MAGI, And Shell

Prompt and MAGI steps put the full prompt in the Markdown body:

```markdown
--- step
id: "summarize-article"
type: "magi"
timeout: 600
output: "text"
---
Prompt text with {{step.output}} references.
```

Shell steps put the command in the Markdown body:

````markdown
--- step
id: "run-example-script"
type: "shell"
timeout: 300
cwd: "@/"
---
```bash
printf 'hello from a deterministic shell step\n'
```
````

### Loop

```markdown
--- step
id: "for-each-symbol"
type: "loop"
stepId: "universe"
parseAs: "json-array"
concurrency: 3
---

--- step
id: "research-one"
parent: "for-each-symbol"
type: "prompt"
output: "json"
timeout: 900
---
Research {{item}} and return JSON.
```

Loop steps parse another step's output as a JSON array or as lines and run child steps once per item. The current item is available to child steps through the loop context.

### Condition

````markdown
--- step
id: "should-store"
type: "condition"
question: "Does {{summary.output}} contain durable information worth storing?"
---

--- step
id: "store"
parent: "should-store"
branch: "yes"
type: "shell"
timeout: 60
cwd: "@/"
---
```bash
curl -fsS \
  -H 'content-type: application/json' \
  --data '{"memory":"{{summary.output}}","tags":["chat-review"],"metadata":{"domain":"chat"}}' \
  http://127.0.0.1:3000/api/memory/dedup-store
```
````

Condition steps ask the model a yes/no question and execute child steps whose `branch` is `yes` or `no`.

### Until

````markdown
--- step
id: "drain-queue"
type: "until"
condition: "No more queue items are available."
maxIterations: 10
---

--- step
id: "claim"
parent: "drain-queue"
type: "shell"
timeout: 60
cwd: "@/"
---
```bash
sqlite3 ~/.assistant/app.sqlite 'SELECT id FROM work_queue WHERE status = "queued" LIMIT 5'
```
````

Until steps repeat the body until the condition is met or `maxIterations` is reached.

## Step Metadata

| Field | Description |
|---|---|
| `id` | Stable step id. Required when another step references this step |
| `label` | Optional display label |
| `type` | Required step type: `prompt`, `magi`, `shell`, `loop`, `condition`, or `until` |
| `parent` | Optional parent step id for loop, condition, or until nesting |
| `branch` | `yes` or `no` when the parent is a condition |
| `dependsOn` | Comma-separated step ids that must finish first |
| `timeout` | Step wall-clock limit in seconds. `0` means no limit. Values clamp to `0`-`3600` |
| `resumePolicy` | `auto`, `idempotent`, or `non_resumable`. Interrupted non-resumable steps fail the resumed run instead of being rerun |
| `idempotencyKey` | Optional audit key for steps that mutate persistent or external state |
| `output` | Prompt/MAGI output type: `text` or `json` |
| `cwd` | Shell working directory |
| `stepId` | Loop source step id |
| `parseAs` | Loop source parser: `json-array` or `lines` |
| `concurrency` | Loop child concurrency |
| `question` | Condition question; can also be the step body |
| `condition` | Until stop condition; can also be the step body |
| `maxIterations` | Until loop cap |

Unknown step metadata keys are rejected. Put prose such as `Goal:` or `Output:` in the body after the closing `---`, not inside the step metadata block.

## Template References

Task steps can reference prior outputs with `{{stepId.output}}`. Initial task inputs are also exposed as outputs, so an enqueued run with `{"symbol":"EXAMPLE.US"}` can reference `{{symbol.output}}`. Missing template references fail the step. If a missing value is intentional, make it explicit with `?`, for example `{{previous-draft.output?}}`.

## Scratchpad Convention

Tasks that need durable intermediate state should write under:

```text
~/.assistant/users/<user-id>/scratchpad/tasks/<task-id>/
```

Use scratchpad queue tools for JSONL queues. They create a simple per-file lock next to the queue file and expire stale locks by file mtime.
