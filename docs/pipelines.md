# Tasks and Pipelines

Tasks and pipelines are the automation model. A task describes one reusable unit of work. A pipeline chains tasks together and decides when or how each task runs. Pipeline-specific one-off prompts, MAGI calls, and shell commands should live inline in the pipeline Markdown instead of being split into separate task files.

Core definitions live in repo files:

```text
data/tasks/<task-id>.md
data/pipelines/<pipeline-id>.md
```

User-created tasks live in `~/.assistant/tasks/<task-id>.md`. User-created pipelines live in `~/.assistant/pipelines/<pipeline-id>.md`.
Core definitions are read-only from the app UI; edit them in the repo.

## Task Definition

```markdown
---
name: "Summarize Article"
type: "prompt"
timeout: 600
description: "Summarize one article into durable research notes."
output: "json"
---
Summarize {{article.output}} as JSON.
```

| Field | Description |
|---|---|
| `id` | Stable lowercase id using letters, numbers, dots, underscores, or dashes. The id comes from the filename |
| `name` | Human-readable name shown in the UI |
| `description` | Optional description of what the task does |
| `type` | `prompt`, `magi`, or `shell` |
| `timeout` | Step wall-clock limit in seconds. `0` means no limit. Values clamp to `0`-`3600` |
| `output` | Optional prompt/MAGI output type: `text` or `json` |
| `cwd` | Optional shell working directory |
| body | Prompt/MAGI text or shell command text |

Prompt and MAGI tasks put the full prompt in the Markdown body:

```markdown
---
name: "Summarize Article"
type: "magi"
timeout: 600
output: "text"
---
Prompt text with {{step.output}} references.
```

Shell tasks put the command in the Markdown body:

```markdown
---
name: "Run Example Script"
type: "shell"
timeout: 300
cwd: "@/"
---
node scripts/example.mjs
```

## Pipeline Definition

Pipeline ids come from the Markdown file name. The file starts with frontmatter, then each step starts with an explicit `--- step` metadata block. Text after a step block belongs to that step until the next `--- step` block, so normal Markdown headings inside prompts remain prompt text.

```markdown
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
task: "summarize-article"
input.article: "{{claim.output}}"
timeout: 900
---
```

| Field | Description |
|---|---|
| `enabled` | Whether the scheduler may run the pipeline |
| `schedule` | Optional five-field cron expression |
| `staleAfterSeconds` | Optional interval-style policy: queue if the last success is older than this |
| `runWhen` | `idle` queues only when the agent is idle; `immediate` may queue while busy but still runs through the single queue pump |
| `priority` | Higher priority queue items run first |

Pipeline start policy is separate from per-step execution. Shell tasks can run as soon as the pipeline reaches them. Prompt, MAGI, condition, and until-condition evaluations wait for the central agent-idle gate before they call the LLM.

## Step Types

### Task Step

```markdown
--- step
id: "research"
task: "research-security-news"
input.symbol: "EXAMPLE.US"
dependsOn: "queries"
timeout: 900
---
```

Task steps run a referenced task. `inputs` are injected into template substitution as synthetic previous outputs. `dependsOn` prevents a step from running until referenced steps are complete.

### Loop Step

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
task: "research-security-news"
---
```

Loop steps parse another step's output as a JSON array or as lines and run child steps once per item. The current item is available to child steps through the loop context.

### Condition Step

```markdown
--- step
id: "should-store"
type: "condition"
question: "Does {{summary.output}} contain durable information worth storing?"
---

--- step
id: "store"
parent: "should-store"
branch: "yes"
task: "dedup-store-openmemory-memory"
input.memory: "{{summary.output}}"
---
```

Condition steps ask the model a yes/no question and execute child steps whose `branch` is `yes` or `no`.

### Until Step

```markdown
--- step
id: "drain-queue"
type: "until"
condition: "No more queue items are available."
maxIterations: 10
---

--- step
id: "claim"
parent: "drain-queue"
task: "claim-queue-items"
---
```

Until steps repeat the body until the condition is met or `maxIterations` is reached.

### Inline Step

Pipelines can also contain one-off prompt, MAGI, or shell steps. Use these when the step belongs only to this pipeline and should not become a reusable task.

````markdown
--- step
id: "pick-useful-result"
type: "prompt"
output: "json"
timeout: 360
---

Pick the most useful search result from {{search.output}}.

## Output

Return JSON only.

--- step
id: "fetch-article"
type: "shell"
timeout: 30
cwd: "@/"
---

```bash
node scripts/fetch-article-content.mjs --input @/scratchpad/article.json
```
````

## Step Metadata

| Field | Description |
|---|---|
| `id` | Stable step id. Required when another step references this step |
| `label` | Optional display label |
| `task` | Referenced reusable task id. Do not use this for inline prompt text |
| `type` | Optional step type: `task`, `prompt`, `magi`, `shell`, `loop`, `condition`, or `until` |
| `parent` | Optional parent step id for loop, condition, or until nesting |
| `branch` | `yes` or `no` when the parent is a condition |
| `dependsOn` | Comma-separated step ids that must finish first |
| `timeout` | Step wall-clock limit in seconds |
| `input.<name>` | Synthetic input value for referenced task templates |

Unknown step metadata keys are rejected. Put prose such as `Goal:` or `Output:` in the body after the closing `---`, not inside the step metadata block.

## Template References

Tasks can reference prior outputs with `{{stepId.output}}`. Initial pipeline inputs are also exposed as outputs, so an enqueued run with `{"symbol":"EXAMPLE.US"}` can reference `{{symbol.output}}`.

## Scratchpad Convention

Pipelines that need durable intermediate state should write under:

```text
~/.assistant/users/<user-id>/scratchpad/pipelines/<pipeline-id>/
```

Use scratchpad queue tools for JSONL queues. They create a simple per-file lock next to the queue file and expire stale locks by file mtime.

## JSON Pipeline Conversion

Older user pipeline JSON files can be converted once:

```bash
npm run pipelines:convert -- ~/.assistant/pipelines
```

The converter writes matching `.md` files and leaves `.json` files in place by default. After the Markdown-based app has been deployed and restarted, remove the old JSON files manually or rerun with `--remove-json` if you intentionally want to delete them.
