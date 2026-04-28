# subtask2

OpenCode plugin that replaces OpenCode's hidden synthetic summarization with explicit, deterministic control flow. Installed as `@spoons-and-mirrors/subtask2@latest`.

**Problem it solves:** Without subtask2, a multi-phase command relies on the LLM to remember where it is, decide what comes next, and self-orchestrate across many steps. Local LLMs fail at this — they loop, lose state, or hallucinate completion. subtask2 moves sequencing out of the model and into the plugin.

**Core principle:** Commands express goals. subtask2 controls when the next goal runs.

---

## Command Frontmatter Fields

Added to `.opencode/commands/<name>.md` frontmatter:

| Field | Type | Description |
|-------|------|-------------|
| `subtask` | `true` | Marks this command as a subtask2-managed command. Required to enable all other fields. |
| `return` | string or array | What runs after this command completes. Text → visible message. `/command` → command execution. Array → sequential chain. |
| `parallel` | string or array | Commands to run concurrently alongside this command's body. |
| `loop` | integer | Maximum number of times to repeat this command. |
| `until` | string | Condition evaluated by the main session against real artifacts. Loop continues until condition is met or `loop` limit is reached. |

### `return` chain

```yaml
---
subtask: true
return:
  - /next-command
  - /then-this-command
  - Some prompt to run after that
---
```

Returns are sequential. Each fires only after the previous completes. Text returns become visible user messages. `/command` returns trigger that command immediately.

### `parallel`

```yaml
---
subtask: true
parallel:
  - /plan-option-a
  - /plan-option-b
return:
  - Compare both plans and decide
---
```

Parallel commands run concurrently with the main command body. Only the parent's `return` applies — nested returns in parallel commands are ignored. Max nesting depth: 5.

### `loop` + `until`

```yaml
---
subtask: true
loop: 10
until: all tests pass with coverage above 80%
---
```

The main session evaluates the `until` condition by reading real artifacts (files, test output), not synthetic keywords. It responds with `<subtask2 loop="break"/>` to stop or continues the loop. `loop` is a hard cap — the loop stops even if `until` is not yet met.

---

## Inline Overrides

Override any frontmatter parameter at invocation time without modifying the command file:

```
/command {model:anthropic/claude-sonnet-4 && agent:build && loop:5 && until:done}
```

Supported override keys: `model`, `agent`, `loop`, `until`, `as`, `return`, `parallel`.

---

## Inline Subtasks

Run a subtask without a command file:

```
/subtask {overrides} prompt text here
```

Examples:
```
/subtask Research AAPL: search for recent news, write findings to investments-analysis/securities/AAPL/facts/
/subtask {as:plan} Design the data model for this feature
/subtask {model:anthropic/claude-opus-4.5 && loop:3 && until:no lint errors} Fix all lint errors
```

The `/subtask` command is registered dynamically by the plugin — no file needed.

---

## Context Passing

### `{as:name}` and `$RESULT[name]`

Capture a subtask's output and reference it later:

```yaml
return:
  - /research {as:research}
  - /design {as:design}
  - Implement based on $RESULT[research] and $RESULT[design]
```

### `$TURN[n]`

Inject prior conversation turns into a command or prompt:

| Syntax | Meaning |
|--------|---------|
| `$TURN[6]` | Last 6 messages |
| `$TURN[:3]` | 3rd message from the end |
| `$TURN[*]` | Entire session |

```yaml
return:
  - Review and challenge: $TURN[6]
```

---

## Design Rules for Commands Using subtask2

**One command, one goal.** A command should do one thing and express it as a goal ("research this security"), not a procedure ("run 3 searches then write 2 files"). The agent decides how; subtask2 decides what's next.

**Each phase is a separate file.** Every phase in a multi-step workflow must be its own `.opencode/commands/<name>.md` file. Inline `/subtask` is for ad-hoc one-offs only — not for workflow phases. File-based commands are versioned, inspectable, and reusable.

**Split phases, don't orchestrate.** Multi-phase work → one command per phase, connected by `return:`. Never ask a single command's agent to loop over a dynamic list or manage state across phases.

**No hardcoded specifics in command bodies.** Dates, counts, query strings, file paths with timestamps — these are agent decisions at runtime. A command that hardcodes them optimizes for today and breaks tomorrow.

**Loop with `until` for quality gates.** If a phase needs to repeat until something is true, use `loop` + `until`. Don't ask the agent to decide when it's done.

**Use `parallel` for independent work.** If two subtasks don't depend on each other's output, run them concurrently.

**`$RESULT` for explicit handoff.** When a later phase needs output from an earlier one, name it with `{as:}` and reference it with `$RESULT[]`. Don't rely on the agent to remember prior output.

---

## Examples

### Sequential phases
```yaml
---
subtask: true
return:
  - /phase-two
  - /phase-three
---
Do phase one work.
```

### Parallel research, then synthesis
```yaml
---
subtask: true
parallel:
  - /research-approach-a
  - /research-approach-b
return:
  - Compare both and recommend the better approach
---
```

### Quality gate loop
```yaml
---
subtask: true
loop: 5
until: all tests pass
---
Fix the failing tests.
```

### Named result handoff
```yaml
---
subtask: true
return:
  - /analyze {as:analysis}
  - Write a report based on $RESULT[analysis]
---
```
