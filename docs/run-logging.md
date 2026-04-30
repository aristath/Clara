# Run Logging

Every workflow execution produces a detailed log file for debugging and auditing.

## Log Storage

Logs are stored in `~/.assistant/run-logs/<run-id>/` where `<run-id>` is a UUID generated for each workflow execution.

### Log Files

Each run directory contains numbered log files:
- `001.log`, `002.log`, `003.log`, ...

### File Rotation

Each log file is capped at **128,000 characters** (~32k tokens). When a file would exceed this limit, a new file is started. This prevents any single log file from growing unbounded.

## Log Format

Each log entry follows a consistent format:

```
================================================================================
2026-04-30T03:48:38.726Z | run_start
step:  research
label: Research Topic
loop:  research-loop/0
---
<content>
================================================================================

```

### Entry Fields

| Field | Description |
|---|---|
| Timestamp | ISO 8601 timestamp of the event |
| `eventType` | The type of event (see below) |
| `step` | Step ID (if applicable) |
| `label` | Step label (if applicable) |
| `loop` | Loop path showing nesting (e.g., `parent-loop/child-loop[2]/until[1]`) |
| `tool` | Tool name (for tool-related events) |
| Content | The event content, prefixed with `---` |

### Event Types

| Event | Description |
|---|---|
| `run_start` | Workflow execution started |
| `run_end` | Workflow completed successfully |
| `run_error` | Workflow ended with errors |
| `run_cancelled` | Workflow was cancelled |
| `step_start` | A step began execution |
| `step_end` | A step completed (includes output) |
| `step_error` | A step failed (includes error message) |
| `user_prompt` | The prompt sent to the LLM (for prompt/magi/condition steps) |
| `llm_response` | The LLM's text response |
| `tool_call` | A tool was called (includes tool name and arguments) |
| `tool_result` | A tool returned a result |
| `shell_command` | A shell command was executed |
| `shell_result` | Shell command output |

## Run Logger Interface

```typescript
interface RunLogger {
  runId: string
  log(fields: StepLogFields): void
  finish(status: "done" | "error" | "cancelled"): void
}

interface StepLogFields {
  eventType: string
  stepId?: string
  stepLabel?: string
  loopPath?: string
  toolName?: string
  content?: string
}
```

## Creating a Run Log

```typescript
import { startRunLog } from "./run-log"

const logger = startRunLog(workflowId, workflowName)
// logger.runId is the UUID for this run

// Log events
logger.log({ eventType: "step_start", stepId: "research", stepLabel: "Research" })
logger.log({ eventType: "step_end", stepId: "research", content: "Research results..." })

// When done
logger.finish("done")  // or "error" or "cancelled"
```

## Run Registry

The run registry (`src/lib/server/run-registry.ts`) is an in-memory event buffer that enables SSE reconnection for workflow runs. It's separate from the filesystem logs.

**Key behaviors:**
- Events are capped at 1000 per run (oldest dropped FIFO)
- `node:token` events are NOT stored in the registry (to save memory) — only structural events (start, complete, error, etc.)
- Real-time listeners are notified of every event for SSE reconnection
- Runs are auto-deleted from the registry after 5 minutes
- The GET `/api/workflows/<id>/run` endpoint replays stored events and subscribes for live updates

## Accessing Logs

Logs are stored on the filesystem at `~/.assistant/run-logs/<run-id>/`. They can be:

1. Read directly from the filesystem
2. Accessed via API endpoints (if implemented)
3. Used for debugging failed workflow runs

## Log Example

A complete run log for a workflow with a loop might look like:

```
================================================================================
2026-04-30T03:48:38.726Z | run_start
step:  identify
label: Identify Securities
---
workflow: analyze-securities-universe
name:     Analyze Securities Universe
run_id:   76047091-62e6-4e9e-890e-af705a2be603
================================================================================

================================================================================
2026-04-30T03:48:39.100Z | step_start
step:  identify
label: Identify Securities
================================================================================

================================================================================
2026-04-30T03:48:42.500Z | user_prompt
step:  identify
label: Identify Securities
---
Identify the top 10 securities to research...
================================================================================

================================================================================
2026-04-30T03:48:45.000Z | step_end
step:  identify
label: Identify Securities
---
AAPL, GOOGL, MSFT, ...
================================================================================

================================================================================
2026-04-30T03:48:45.100Z | step_start
step:  research
label: Research Each Security
loop:  research-loop[0]
================================================================================

================================================================================
2026-04-30T03:48:45.200Z | tool_call
step:  research
label: Research Each Security
loop:  research-loop[0]
tool: fetch_url
---
{"url": "https://example.com/aapl"}
================================================================================

================================================================================
2026-04-30T03:48:45.500Z | tool_result
step:  research
label: Research Each Security
loop:  research-loop[0]
tool: fetch_url
---
<HTML content stripped to plain text>
================================================================================

================================================================================
2026-04-30T03:48:50.000Z | run_end
================================================================================
```

## Debugging

When a workflow fails:

1. Find the run ID in the workflow API response or scheduler logs
2. Navigate to `~/.assistant/run-logs/<run-id>/`
3. Read the log files in order (`001.log`, `002.log`, etc.)
4. Look for `step_error` events to find where things went wrong
5. Check `tool_result` entries for tool failures
6. Check `llm_response` entries for unexpected model behavior
