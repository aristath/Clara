# Tool execution and background jobs

Durable tool execution is shared by chat, contextual agent execution, and
tool-loop paths. This guide describes the committed implementation; deployment
state requires separate verification. [native tool policy](../packages/conversations/tool_policy.go),
[policy data](../data/tools/execution.json), and [native execution owner](../packages/core/domains/execution.go)
own the contract.

The [Go execution host](../packages/conversations/job_executor.go) owns admission,
dispatch, live registrations, host-wide resource leases, waits, supervision,
cancellation, shutdown and result handoff. It reuses the conversations owner's
durable lifecycle decisions and canonical records. Necessary physical callbacks
to retained playbook and device owners keep their raw handles and returned outcomes
until Go acknowledges settlement. Replacing Core preserves those physical calls
and restores execution ownership from the existing retained observations.

Direct application callers use that same native driver and canonical admission
for ordinary callbacks, including the shared resource leases. Immediate job,
result and conversation controls stay runnable when ordinary slots are full.
The original string or typed callback reply remains in its existing invocation
receipt until the caller acknowledges canonical publication. A lost request
connection stops observation; explicit cancellation addresses the same invocation.
Raw application callbacks preserve external acceptance replies. Go saves that
acceptance and continues supervising the external action; model-facing dispatch
waits for its terminal outcome. A raw acknowledgement cannot retire the recovery
receipt while its canonical job is still queued or running.

## Completion and prerequisites

Every model-facing native tool call waits for its actual result before the
next model generation. There is no execution mode and no accepted-job response
from a tool call. Long-running provider work is polled by the harness until it
finishes. For `run_playbook`, the result means the durable playbook finished,
including its child work, rather than merely entering a queue.

Tool results return for continuation, including failures and unknown outcomes. Private thought sessions stop when a finishing tool archives them.

Internal deterministic workflows retain `_execution.depends_on` for prerequisite
job IDs. `_execution.mode` is rejected. Prerequisites and resource reservations
remain independent of model execution: GPU/browser and per-user mail/phone work
retain their existing serialization. A dependency does not substitute its output
into another call's arguments.

The media-library HTTP workflow queues its own generation request and reports its
progress to the UI. This is independent of LLM tool execution; it does not expose
an alternative tool-call mode.

Admission is persisted before execution. Reusing a run/call identity with
different arguments is rejected. Recovery waits for matching existing work instead
of submitting it again. Cancellation cannot undo completed external actions.

## Persistence, recovery, and delivery

The originating chat Markdown file owns each action and its durable
failure/resume delivery state. Standalone generations own a small Markdown action record. See [storage](tool-job-storage.md).
Only unfinished work remains in the active ledger. A job holds owner/session/run, call identity,
arguments, resource/dependency keys, external references and delivery state while
queued, running or pending. On completion its result is handed to the caller,
conversation or media library. A completed chat action retires into its originating
transcript; a standalone action's file and active indexes are removed. Failed,
cancelled and unknown outcomes follow the same rule. There is no separate
completed-job archive or receipt store. Generated assets retain their own
prompt, settings and provenance.

If a finished child is needed by an unfinished workflow, its outcome becomes
that parent's progress checkpoint. Temporary child-call execution receipts retire
with the parent; chat-owned loop iteration metadata and results remain available
in the existing action record for result readers. A chat response
still awaiting dispatch is a separate minimal pending continuation; it retains
only routing and a bounded outcome hint, and is removed after acknowledgement.

[Executor](../packages/conversations/job_executor.go) and
[video backend orchestration](../packages/core/domains/media_video.go) distinguish local completion
from external phone/email/research acceptance. Startup recovery reconciles
persisted state; uncertain actions are not treated as completed success.
The one-second supervisor polls and delivers terminal results.
Startup inventories include profiles absent from configured settings. An unavailable
inventory defers resource admission while unrelated resource-free work can proceed.
Core registers a claim before publication and reconciles lost acknowledgements
against the existing running row before invoking its callback. Once an action
returns, retries retain that exact outcome and repair publication without executing
again. Accepted delivery acknowledgements and resource release also recover without
repeating the callback. Shutdown waits for retained publication work and applies
native recovery policy without turning shutdown into an explicit user cancellation.
Interrupted status observations keep their original invocation and physical receipts
for recovery; shutdown does not wait for an acknowledgement of an unfinished lookup.
An undelivered standalone result remains protected if its known action record
disappears: retrieval waits for repair instead of treating it as retired history.
Delivered records can retire normally. Shutdown mirrors the final owner checkpoint
before its observation listener closes.
[Native chat delivery](../packages/core/domains/tool_delivery.go) attaches owned
assets/results to the originating conversation; the
[native recovery owner](../packages/core/domains/tool_failure_recovery.go) handles
failure eligibility and submits continuations through the existing dispatcher.
Publication receipts remain until canonical delivery acknowledgement; repair
preserves accepted output and newer edits without repeating the action. See the
[result and recovery handoff](go-result-recovery-handoff.md).

Use [storage](storage.md), [tools](tools.md), and [chat](chat.md) for ownership,
discovery, and transcript contracts. Backend-specific cancellation and cleanup limits still apply; see
[images](images.md#acceptance-recovery-and-cancellation) and [videos](videos.md#runtime-and-provenance).

### Exact follow-up calls for Clara

A job ID from existing work, a recovery reference, or the media library can be
inspected while it remains pending. It is not a backend image/video ID, playbook
ID, or chat message ID. Use the exact returned identifier:

```json
{ "job_id": "clara-job-id" }
```

That object is accepted by `tool_job_status` and `tool_job_cancel`. To wait,
call `tool_job_wait` with
`{"job_id":"clara-job-id","timeout_seconds":60}`. The timeout is an
optional nonnegative number of seconds, with no wait deadline when omitted.
A wait timeout reports that the job is still running; it neither cancels it nor
authorizes a duplicate submission. Continue observing that same ID.

`tool_job_status` can return `ok: true` when the job itself failed: this means
the status read succeeded. Inspect `data.status` and the available `data.result`.
`queued`, `running`, and `pending` are nonterminal. `succeeded`, `failed`,
`cancelled`, and `unknown` are terminal; `unknown` requires checking the external
target before retrying its action. `tool_job_wait` returns the terminal tool
result, including attachments. Large model-facing results use the normal
conversation-owned result cache. Standalone job IDs retire after handoff;
chat-owned results and iteration references remain in the conversation. Cancellation
can return a still-pending job while its backend is stopping. Check the returned
status before claiming it stopped.

Ordinary native tool calls already wait when their result is
needed for the next step. `depends_on` delays execution until existing
prerequisite jobs settle successfully; it does not substitute their results into
arguments. Read their outputs explicitly to construct dependent arguments.
Immediate conversation/job-control tools reject unsupported dependency options. These controls are for workflow integrations; ordinary revealed schemas omit them.

## Bounded model context

Pending jobs retain their complete typed arguments, progress and external handles.
Completed results belong to their caller, the conversation and saved assets. Model-facing output is a bounded projection; workflow execution
still receives full typed data. The legacy `streamWithTools` adapter also uses
the shared materializer, bounded wire projection, and final request preflight.
Large iteration pages use one total byte budget,
return the actual `next_offset`, and reference exact stored iteration output.

`read_tool_result` accepts these session-owned references. Message references
remain available while the source message exists, including after restart and
archive/restore. Chat-owned job and workflow references resolve canonical results
from the owning conversation after completion. Standalone results remain protected
until their handoff finishes:

- `message:<message-id>:result:<part-id>` for the original tool response from this chat;
- `job:<job-id>:result` for the exact saved result JSON;
- `job:<job-id>:arguments` for the original normalized arguments;
- `job:<job-id>:record` for status, ownership, arguments, output, and external receipts;
- `loop:<job-id>:<iteration>:result` for an exact iteration result; and
- `checkpoint:<hash>` for a paged recovery manifest.

Follow the returned `nextOffset`: it counts Unicode characters for output/records
and jobs for manifests. Manifest ordering is frozen when saved so status changes
cannot cause paging to skip entries. Unknown/failed/pending jobs take priority when
a new manifest is created. The originating task message ID, bounded previews, exact statuses,
result/argument/record references, and status totals provide action awareness even when most output is omitted.

The owning chat stores small checkpoint sections with pending action IDs and observed versions.
Completed IDs, obsolete manifests and legacy job-consumption sidecars are pruned;
there is no separate completed-job consumption history. These manifests track
which checkpoint and job-result versions reached a successful model step;
unpresented entries are not marked incorporated. Recovery data is persisted in the
canonical assistant transcript before dispatch and supplied as an observation,
with trusted recovery instructions kept in the initial system message. Failed
steps keep the durable outbox/restart checkpoint available for another attempt.
Matching still-pending accepted calls are reused instead of executing again.
Completed results already belong to the conversation; unknown outcomes require
target inspection. This guard applies after normal
schema coercion and execution-option removal, under the existing permission scope.
Job control and result retrieval remain available for fresh status and output reads.
The [native callbacks](../packages/core/domains/tool_result_readers.go) use the
existing conversation, action and workflow owners. Ordinary saved conversation
results remain readable during an unrelated action-store outage.
The queue uses metadata-only queries during restart admission, avoiding full-result
loads. Manual Retry atomically retains all jobs accepted by the failed run, unions
those IDs with earlier recovery IDs, and preserves the original user message row.
Pending wait jobs finish before resumed dispatch, including on manual retry.

## Sub-agents and loops

These are model-facing tools with their own JSON format. Folder playbooks use
JavaScript/helper calls described in [playbooks](playbooks.md); do not interchange their loop options or templates.

`spawn_clara_agent`, `consult_magi`, `foreach`, and `repeat` are persisted coordinators. They do not
occupy ordinary tool-worker slots while awaiting their children. The existing Go
conversation owner parses specifications, admits and links iterations, reconciles
saved outcomes, and decides progress, stopping, and cancellation. Core supplies
live execution observations and runs the existing tool and chat queues. Iteration
checkpoints live with the parent job under `iterations/`; tool children have
separate job directories linked by their existing IDs.
Agent bodies use worker conversations and the existing durable chat-message
queue, including the normal tool orchestration, recovery, and rolling-context paths.

`spawn_agent` is a stateless, tool-free model job: only the supplied prompt and
optional named Markdown instructions enter its full model context. It creates no
chat session. An interrupted request can be retried because it cannot execute
external actions. `consult_magi` retains three sequential isolated reviewer jobs
and one isolated aggregator job, reusing saved responses after restart.
Missing or damaged checkpoints, worker receipts, or completion records defer the
affected workflow until repaired; they never authorize another accepted action
or become a successful empty result. Other healthy workflows continue.

`foreach` processes a JSON array. Its default concurrency is 1; `concurrency`
accepts 1–64. An empty array completes without work. Each agent item gets a
separate worker conversation. `repeat` is sequential: specify a positive `count`,
or `until` with a positive `max_iterations`. Agent repetitions retain one worker
conversation. `interval_seconds` optionally delays the next iteration after
completion; the delay uses persisted timestamps and survives restarts.

Internal workflow dispatch may detach loop tools. Native model calls wait when the caller
needs completion. Each `body` contains either `tool` and optional `args`, or
`prompt` with optional `agent`, `system_prompt`, and `reasoning_effort`.
`spawn_clara_agent` accepts the same optional `reasoning_effort`. Workers default to the
first configured reasoning level (the lowest entry in Settings),
independently of the parent chat. An explicit choice is saved with the worker
conversation and restored on tool continuations and repeated iterations.
If that choice becomes unavailable, the worker falls back to the lowest current
level. An empty configured list omits reasoning effort. Nested workers default
to the lowest too, unless their caller supplies a choice. Direct tool bodies do not
add an extra agent run. Their results are recorded only after actual execution or tracked
external work finishes, including tools backed by a remote job.

```json
{
  "items": [{ "path": "/tmp/a.txt" }, { "path": "/tmp/b.txt" }],
  "body": {
    "tool": "read_file",
    "args": { "path": { "$loop": "item.path" } }
  },
  "concurrency": 2
}
```

Single-key argument objects such as `{"$loop":"item"}` preserve the referenced
JSON type. Dotted paths, zero-based `index`, and `previous` are supported; the
first `previous` is null. Prompt placeholders use `{{item}}`, `{{index}}`, or
`{{previous.data.field}}`. Previous-result references require concurrency 1.
Agent prompts also receive the iteration input as JSON data.

```json
{
  "body": { "prompt": "Perform the next step and return JSON with done." },
  "until": { "path": "data.json.done", "equals": true },
  "max_iterations": 10,
  "interval_seconds": 5
}
```

`until.path` addresses the iteration's `ToolResult`; JSON-only agent replies are
available under `data.json`. Equality compares JSON values and types. A missing
path is an error; reaching the limit without matching the condition fails.
`on_error: "stop"` is the default and prevents admitting further iterations after
failure; already-started work settles. `"continue"` processes the remaining work
while retaining failures in the final outcome. A loop returns one aggregate
parent failure event rather than an event for each direct tool iteration.

Use `tool_job_status` for progress, `tool_job_wait` for the terminal result, and
`tool_job_cancel` to stop further work and request child cancellation. Use
`loop_results(job_id, offset, limit)` to read iteration status, child/worker
references, and results while the parent is pending. The final result carries
`data.results` with each iteration's typed output; completed checkpoints are removed. The default page size is 20, with a maximum of 100.
Coordinator admission is resumable; a started mutation whose outcome is unknown
is never automatically replayed. Queued iteration checkpoints resume admission
before the workflow can complete. Ancestor waits, cancellation, dependencies, and
resource conflicts that would deadlock are rejected.

Saved attachment and artifact references flow through worker and loop results
to the caller, with duplicate references removed. They do not require another
generation call. Repeated workers retain their conversation, while each iteration's
child job IDs, attachments, and artifacts include only work owned by that iteration,
including recovery after interruption. For conditional agent loops, `data.json` parses the final text
block after tool activity, so earlier progress text does not corrupt the JSON.
