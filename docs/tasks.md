# Tasks

Tasks are the runtime model for scheduled automation. Each task is a self-contained Markdown file with metadata, schedule policy, and inline steps. There is no separate reusable step-task registry.

Core definitions live in repo files:

```text
data/tasks/<task-id>.md
```

Local task files live in `~/.clara/tasks/<task-id>.md`. When a local file has
the same id as a Core task, the local file replaces the Core definition at
runtime. Editing a Core task from the UI writes that local override instead of
changing the repo file.

Each task may set `cwd` in its frontmatter. If omitted, Clara uses
`@/tasks/artifacts/{{task-id}}`, which resolves to:

```text
~/.clara/tasks/artifacts/<task-id>/
```

Inside task runtime strings, `TASK_CWD` and `Task_CWD()` expand to the current
task cwd. `Task_CWD("other-task")` expands to another task id's canonical cwd.

```text
sqlite3 ~/.clara/app.sqlite 'SELECT id FROM work_queue WHERE status = "queued" LIMIT 5'
```

## Tool Steps

Tasks can call Clara tools deterministically with `type: "tool"`. This does not
ask the LLM to choose or call a tool; the task engine calls the named built-in or
MCP tool directly, logs the call/result, and stores the text result as the step
output.

````md
--- step
id: "research-ids"
type: "tool"
tool: "query_memory_ids"
---

```json
{
  "tags_all": ["CAT.3750.AS"],
  "where": [
    { "field": "kind", "op": "eq", "value": "research-summary" }
  ],
  "sort": [
    { "field": "as_of", "direction": "desc" }
  ]
}
```
````

Tool args support the same task templates as prompts and shell commands, so a
later step can use values such as `{{fetch-symbol.output}}`, `{{item}}`, or
`{{item.symbol}}`. If an argument value is exactly a `.json` template such as
`"{{item.at.json}}"`, the task engine passes the parsed JSON value instead of a
string.

## JSON Outputs

Inline prompt, MAGI, shell, and tool steps may set `output: "json"` in their
step metadata. The task engine stores the step output as canonical JSON and runs
the same JSON normalization/repair path used for LLM responses before later
steps can reference it.

Use this for deterministic shell or tool steps that must hand structured data to
later steps:

````md
--- step
id: "read-rating"
type: "shell"
output: "json"
---

```bash
node scripts/read-rating.mjs
```
````

## Deterministic Retry Loops

Use `type: "until"` with `stopStepId` for retry loops that should stop when a
child step emits a specific JSON value. This avoids using an LLM to answer
simple validator questions.

````md
--- step
id: "retry-rating"
type: "until"
maxIterations: 5
stopStepId: "validate-rating"
stopPath: "valid"
stopEquals: true
---

--- step
id: "write-rating"
parent: "retry-rating"
type: "prompt"
---

Write the replacement JSON file. Previous validator output:
{{validate-rating.output?}}

--- step
id: "validate-rating"
parent: "retry-rating"
type: "shell"
output: "json"
---

```bash
node scripts/validate-rating.mjs
```
````
