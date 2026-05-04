# Workflow Engine

Workflows are JSON-defined step graphs that orchestrate LLM calls, shell commands, loops, and conditions. They're the core automation engine — everything from data gathering to analysis pipelines flows through them.

## Workflow Structure

```json
{
  "id": "my-workflow",
  "name": "My Workflow",
  "schedule": null,
  "schedulePolicy": {
    "staleAfterSeconds": 43200,
    "runWhen": "idle",
    "priority": 0
  },
  "enabled": false,
  "steps": [ ... ]
}
```

| Field | Type | Description |
|---|---|---|
| `id` | string | Kebab-case slug, unique identifier (used for file name and API references) |
| `name` | string | Human-readable name |
| `schedule` | string \| null | Cron expression for scheduled execution, or `null` |
| `schedulePolicy` | object | Optional loose scheduling policy. `staleAfterSeconds` runs the workflow when its last success is older than N seconds; `runWhen` can be `"idle"` or `"immediate"`; `priority` orders queued work. |
| `enabled` | boolean | Whether the scheduler should run this workflow |
| `steps` | FlowStep[] | Ordered list of steps to execute |

## Step Types

Every step has `id`, `label`, and `config`. Steps produce text output that downstream steps can reference.

Common optional fields:

| Field | Type | Description |
|---|---|---|
| `timeout` | number | Maximum wall-clock seconds for the whole step, including LLM calls, tool calls, nested workflows, and branch/body execution. `0` or omitted means no limit. Values are clamped to `0`-`3600`. |
| `retrospective` | boolean | When `true`, write per-step logs and run the retrospective workflow after the step finishes. |

### `prompt` — LLM Call

Sends a prompt to the LLM and captures the response.

```json
{
  "type": "prompt",
  "id": "research",
  "label": "Research Topic",
  "config": {
    "prompt": "Research the latest developments in {{topic}}.",
    "outputType": "text"
  }
}
```

| Config Field | Type | Required | Description |
|---|---|---|---|
| `prompt` | string | Yes | The prompt text (supports template substitution) |
| `outputType` | `"text"` \| `"json"` | No | If `"json"`, the output is parsed and repaired as JSON using `jsonrepair`. If omitted or `"text"`, the raw text response is used. |

**Output:** The LLM's final text response (or repaired JSON).

### `condition` — Branching

Asks the LLM a yes/no question and branches execution based on the answer.

```json
{
  "type": "condition",
  "id": "should-continue",
  "label": "Should Continue?",
  "config": {
    "question": "Is the research sufficient to proceed?"
  },
  "yes": [ ... steps for yes branch ... ],
  "no": [ ... steps for no branch ... ]
}
```

| Config Field | Type | Required | Description |
|---|---|---|---|
| `question` | string | Yes | The yes/no question to ask the LLM |

**How it works:**
1. The LLM is prompted with the previous step's output as context (if available) plus the question
2. The response must start with "yes" or "no" (case-insensitive)
3. The appropriate branch (`yes` or `no`) is executed
4. The branch's final output becomes the condition step's output

**Output:** `"yes"` or `"no"` (or the final output of the executed branch).

### `loop` — Iteration

Iterates over items from a previous step's output, running a body of steps for each item.

```json
{
  "type": "loop",
  "id": "research-securities",
  "label": "Research Each Security",
  "config": {
    "stepId": "securities-list",
    "parseAs": "lines",
    "concurrency": 3
  },
  "body": [
    {
      "type": "prompt",
      "id": "security-research",
      "label": "Research {{item}}",
      "config": { "prompt": "Research the company {{item}}." }
    }
  ]
}
```

| Config Field | Type | Required | Description |
|---|---|---|---|
| `stepId` | string | Yes | ID of the step whose output provides the items to iterate over |
| `parseAs` | `"lines"` \| `"json-array"` | Yes | How to parse the source output |
| `concurrency` | number | No | Number of parallel workers (1 = sequential, >1 = parallel). Defaults to 1. |

**`parseAs` behavior:**
- `"lines"` — Splits the source output by newlines, trims whitespace, filters empty lines
- `"json-array"` — Parses as JSON array. Each element is converted to string (strings are used as-is, objects are JSON-stringified). Falls back to line splitting on parse failure.

**Parallel execution:** When `concurrency > 1`, a worker pool processes items concurrently. Each worker gets a snapshot of the parent outputs (not shared state). Results are collected in order.

**Output:** A summary string like `"Completed N iterations"`. The per-iteration outputs are NOT stored in the step outputs map to avoid context blowup — iterations should capture their results via tools (memory, file writes, etc.).

### `until` — Repeat Until Condition

Repeats a body of steps until an LLM-evaluated condition is met, up to a maximum number of iterations.

```json
{
  "type": "until",
  "id": "refine-research",
  "label": "Refine Until Sufficient",
  "config": {
    "condition": "Is the research detailed enough?",
    "maxIterations": 5
  },
  "body": [
    {
      "type": "prompt",
      "id": "refine",
      "label": "Refine Research",
      "config": { "prompt": "Based on previous results, refine the research." }
    }
  ]
}
```

| Config Field | Type | Required | Description |
|---|---|---|---|
| `condition` | string | Yes | The yes/no condition to check after each iteration |
| `maxIterations` | number | No | Maximum iterations before stopping. Defaults to 10. |

**How it works:**
1. Execute the body steps
2. Ask the LLM the condition question (with the last body output as context)
3. If the answer is "yes", exit with `"Approved"`
4. If "no" and iterations remain, repeat from step 1
5. If max iterations reached, exit with `"Not approved after N iterations"`

**Output:** `"Approved"` or `"Not approved after N iterations — skipping"`.

Body outputs are carried forward between iterations — each iteration sees the accumulated state from previous iterations.

## Workflow Scratchpad

Large scheduled workflows should avoid carrying all state through prompt outputs. Use the scratchpad tools for durable intermediate data under:

```text
~/.assistant/users/<user>/scratchpad/workflows/<workflow-id>/
```

Recommended artifact patterns:

| Pattern | Use |
|---|---|
| `latest.json` | Current snapshot, such as a universe list or generated themes |
| `*.jsonl` | Append-friendly logs, discovered articles, findings, and queue files |
| `runs/<timestamp>.md` | Human-readable run notes or summaries |

For resumable pipelines, prefer managed queues:

1. Producer workflow calls `scratchpad_queue_push`.
2. Consumer workflow calls `scratchpad_queue_claim` with a small batch limit.
3. Consumer processes each claimed item.
4. Consumer calls `scratchpad_queue_complete` with `done`, `failed`, or `pending`, passing the claimed item's `id` and `claim_id`.

This keeps each scheduled workflow bounded and lets separate workflows communicate without depending on one giant in-memory execution.

Managed queue files should only be modified with `scratchpad_queue_*` tools. Queue operations use a hidden per-file lock, such as `.pending.jsonl.lock`; lock files are considered stale after 30 minutes.

### `shell` — Command Execution

Runs a shell command and captures stdout/stderr.

```json
{
  "type": "shell",
  "id": "git-status",
  "label": "Check Git Status",
  "config": {
    "command": "git status --porcelain",
    "cwd": "/path/to/repo",
    "timeout": 30
  }
}
```

| Config Field | Type | Required | Description |
|---|---|---|---|
| `command` | string | Yes | The shell command to execute (supports template substitution) |
| `cwd` | string | No | Working directory (supports template substitution) |
| `timeout` | number | No | Timeout in seconds (default: 30) |

**Output:** stdout (trimmed), or stdout + `[stderr]\n<stderr>` if stderr has content. Returns `"(no output)"` if both are empty.

### `magi` — Agent-Powered LLM Call

Like a prompt step, but uses the "magi" agent's system prompt and temperature. Useful for complex tasks that benefit from a specialized agent configuration.

```json
{
  "type": "magi",
  "id": "deep-analysis",
  "label": "Deep Analysis",
  "config": {
    "prompt": "Perform a deep analysis of the following data.",
    "outputType": "text"
  }
}
```

Same config fields as `prompt`. The difference is that it resolves the "magi" agent and uses its system prompt and temperature.

## Template Substitution

Step prompts, shell commands, and shell working directories support template substitution:

### `{{stepId.output}}`

References the output of a previous step by its ID.

```json
{
  "type": "prompt",
  "id": "summary",
  "label": "Summarize",
  "config": {
    "prompt": "Summarize: {{research.output}}"
  }
}
```

If the referenced step hasn't produced output yet, the template is left unchanged (literal `{{stepId.output}}`).

### `{{stepId.json}}`

References the output of a previous step as a JSON string literal. This is useful in shell steps that embed workflow values into Python or JavaScript snippets, because quotes and other special characters are escaped safely.

```json
{
  "type": "shell",
  "id": "search",
  "label": "Search",
  "config": {
    "command": "python3 -c 'query = {{query.json}}; print(query)'"
  }
}
```

### `{{item}}`

In loop contexts, references the current iteration item as a string.

### `{{item.key}}`

In loop contexts, if the item is a JSON object, references a specific key. The key's value is stringified if not already a string.

```json
{
  "type": "loop",
  "id": "process-items",
  "config": {
    "stepId": "items",
    "parseAs": "json-array"
  },
  "body": [
    {
      "type": "prompt",
      "id": "process",
      "config": {
        "prompt": "Process item {{item.name}} with value {{item.value}}"
      }
    }
  ]
}
```

## JSON Output

When `outputType` is `"json"`, the LLM response is processed through `jsonrepair` to fix common JSON issues (trailing commas, missing quotes, etc.). The repaired JSON is returned as a string — it's not parsed into an object, so downstream steps see it as text.

The repair process:
1. Strips `<think>` tags (reasoning content)
2. Runs through `jsonrepair` library
3. Validates with `JSON.parse()` (throws if still invalid)

If the step produces no output at all, it throws an error.

## Execution Flow

1. **Entry:** `executeWorkflow()` creates an LLM client, MCP connection pool, and initial output map
2. **Step execution:** `executeSteps()` iterates through steps sequentially
3. **LLM calls:** Each LLM step streams tokens, handles tool calls in a loop, and captures the final response
4. **Output passing:** Each step stores its output in a shared `Map<string, string>` keyed by step ID
5. **Sub-workflows:** Steps can call `run_workflow()` to execute another workflow as a sub-task
6. **Sub-agents:** Steps can call `spawn_agent()` to run an isolated LLM session with its own context window
7. **Completion:** The final step's output is returned as the workflow result

## Error Handling

- If a step throws an error, execution stops and the error is logged
- The step yields a `node:error` event with the error message
- The workflow returns the last successful output
- Abort signals are checked between steps and during execution

## Run Logs

Every workflow run creates a log directory at `~/.assistant/run-logs/<run-id>/` with numbered log files (each capped at ~128KB / 32k tokens). Logs capture:

- Step start/end events
- Tool calls and results
- Shell commands and outputs
- LLM prompts and responses
- Loop iteration paths

## Data Types

```typescript
interface PromptStepConfig {
  prompt: string
  outputType?: "text" | "json"
}

interface ConditionStepConfig {
  question: string
}

interface LoopStepConfig {
  stepId: string
  parseAs: "lines" | "json-array"
  concurrency?: number
}

interface UntilStepConfig {
  condition: string
  maxIterations: number
}

interface MagiStepConfig {
  prompt: string
  outputType?: "text" | "json"
}

interface ShellStepConfig {
  command: string
  cwd?: string
  timeout?: number
}

interface FlowStepBase {
  id: string
  label: string
  timeout?: number
  retrospective?: boolean
}

type FlowStep =
  | (FlowStepBase & { type: "prompt";    config: PromptStepConfig })
  | (FlowStepBase & { type: "condition"; config: ConditionStepConfig; yes: FlowStep[]; no: FlowStep[] })
  | (FlowStepBase & { type: "loop";      config: LoopStepConfig;      body: FlowStep[] })
  | (FlowStepBase & { type: "until";     config: UntilStepConfig;     body: FlowStep[] })
  | (FlowStepBase & { type: "magi";      config: MagiStepConfig })
  | (FlowStepBase & { type: "shell";     config: ShellStepConfig })

interface Workflow {
  id: string
  name: string
  schedule: string | null
  schedulePolicy?: {
    staleAfterSeconds?: number
    runWhen?: "idle" | "immediate"
    priority?: number
  }
  enabled: boolean
  steps: FlowStep[]
}
```

## Known Issues

See [ISSUES.md](../ISSUES.md) for known problems:
- Context overflow when loops carry too much history
- Silent failures (empty outputs, loop iterations producing nothing)
- XML-format tool calls from some models occasionally break parsing
