# Tool execution and background jobs

Durable tool execution is shared by chat, contextual agent execution, and
tool-loop paths. This guide describes the committed implementation; deployment
state requires separate verification. [execution-policy.ts](../src/lib/server/tools/execution-policy.ts),
[policy data](../data/tools/execution.json), and [job service](../src/lib/server/tools/jobs/service.ts)
own the contract.

## Wait, async, and prerequisites

Ordinary native calls wait for their actual result. The model-facing schemas do
not add scheduling controls to every capability. Inline action scheduling is
owned by the harness: memory and requested work return their results for
continuation; successful presence, sound, speech and inner-thought actions stay
quiet. Failures and unknown outcomes return for consideration. A result
continuation may finish without another visible reply.

Existing integrations and deterministic workflows retain the internal reserved
`_execution` object, with `mode` (`wait` or `async`) and `depends_on` (job IDs).
Unknown controls and malformed prerequisites fail validation. Internal default
policies remain tool-specific; memory operations always require wait execution.
These controls are implementation compatibility, not ordinary model arguments.

Wait returns the completed result and permits a dependent reasoning step.
For `run_playbook`, completion means the durable playbook finished, with its
final output, not merely that it entered the queue. Async
returns a runtime-owned accepted receipt with `job_id`; acceptance is not successful
completion. The job owns a separate cancellation signal, so ordinary chat completion
does not stop detached work. Use `tool_job_status`, `tool_job_wait`, or
`tool_job_cancel` for explicit follow-up. Cancellation cannot undo completed external actions.

`depends_on` accepts up to 100 existing pending job IDs. Resource
keys serialize shared GPU/browser or per-user mail/phone work where configured.
Admission is persisted before acknowledgement; reusing a run/call identity with
different arguments is rejected. Do not resubmit an accepted action to poll it.

## Persistence, recovery, and delivery

The originating chat Markdown file owns each action and its durable
failure/resume delivery state. Standalone generations own a small Markdown action record. See [storage](tool-job-storage.md).
Only unfinished work is retained. A job holds owner/session/run, call identity,
arguments, resource/dependency keys, external references and delivery state while
queued, running or pending. On completion its result is handed to the caller,
conversation or media library, then the entire job directory and indexes are
removed. Failed, cancelled and unknown outcomes follow the same rule. There is
no completed-job archive or receipt store. Generated assets retain their own
prompt, settings and provenance.

If a finished child is needed by an unfinished workflow, its outcome becomes
that parent's progress checkpoint and disappears with the parent. A chat response
still awaiting dispatch is a separate minimal pending continuation; it retains
only routing and a bounded outcome hint, and is removed after acknowledgement.

[Executor](../src/lib/server/tools/jobs/executor.ts) and
[backend](../src/lib/server/tools/jobs/backend.ts) distinguish local completion
from external phone/email/research acceptance. Startup recovery reconciles
persisted state; uncertain actions are not treated as completed success.
The one-second supervisor polls and delivers terminal results.
[Chat delivery](../src/lib/server/chat/tool-job-delivery.ts) attaches owned
assets/results to the originating conversation; the
[failure outbox](../src/lib/server/chat/tool-job-failures.ts) supports later failure handling.

Use [storage](storage.md), [tools](tools.md), and [chat](chat.md) for ownership,
discovery, and transcript contracts. Backend-specific cancellation and cleanup limits still apply; see
[images](images.md#failures-and-cancellation) and [videos](videos.md#raw-tools-runtime-and-provenance).

### Exact follow-up calls for Clara

An async acceptance response supplies `data.job_id`; it may also carry
`execution.jobId`. This is the **Clara tool job ID**, not the backend image/video
ID, a playbook ID, or a chat message ID. Keep it and call:

```json
{ "job_id": "accepted-clara-job-id" }
```

That object is accepted by `tool_job_status` and `tool_job_cancel`. To wait,
call `tool_job_wait` with
`{"job_id":"accepted-clara-job-id","timeout_seconds":60}`. The timeout is an
optional nonnegative number of seconds, with no wait deadline when omitted.
A wait timeout reports that the job is still running; it neither cancels it nor
authorizes a duplicate submission. Continue observing that same ID.

`tool_job_status` can return `ok: true` when the job itself failed: this means
the status read succeeded. Inspect `data.status` and the available `data.result`.
`queued`, `running`, and `pending` are nonterminal. `succeeded`, `failed`,
`cancelled`, and `unknown` are terminal; `unknown` requires checking the external
target before retrying its action. `tool_job_wait` returns the terminal tool
result, including attachments. Large model-facing results use the normal
conversation-owned result cache. Once handoff finishes the job ID no longer
resolves; use the conversation or generated media. Cancellation
can return a still-pending job while its backend is stopping. Check the returned
status before claiming it stopped.

Ordinary native tool calls already wait when their result is
needed for the next step. `depends_on` delays execution until existing
prerequisite jobs settle successfully; it does not substitute their results into
arguments. Read their outputs explicitly to construct dependent arguments.
Immediate conversation/job-control tools reject unsupported async or
dependency options. These controls are for workflow integrations; ordinary revealed schemas omit them.

## Bounded model context

Pending jobs retain their complete typed arguments, progress and external handles.
Completed results belong to their caller, the conversation and saved assets. Model-facing output is a bounded projection; workflow execution
still receives full typed data. The legacy `streamWithTools` adapter also uses
the shared materializer, bounded wire projection, and final request preflight.
Large iteration pages use one total byte budget,
return the actual `next_offset`, and reference exact stored iteration output.

`read_tool_result` accepts these session-owned references. Message references
remain available while the source message exists, including after restart and
archive/restore. Job and workflow references are retained while the owning job or
parent workflow remains pending; completed results are read from the conversation:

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
The queue uses metadata-only queries during restart admission, avoiding full-result
loads. Manual Retry atomically retains all jobs accepted by the failed run, unions
those IDs with earlier recovery IDs, and preserves the original user message row.
Pending wait jobs finish before resumed dispatch, including on manual retry.

## Sub-agents and loops

These are model-facing tools with their own JSON format. Folder playbooks use
JavaScript/helper calls, and Markdown playbooks use the separate authoring syntax
in [playbooks](playbooks.md); do not interchange their loop options or templates.

`spawn_agent`, `foreach`, and `repeat` are persisted coordinators. They do not
occupy ordinary tool-worker slots while awaiting their children. Iteration
checkpoints live with the parent job under `iterations/`; tool children have
separate job directories linked by their existing IDs.
Agent bodies use worker conversations and the existing durable chat-message
queue, including the normal tool orchestration, recovery, and rolling-context paths.

`foreach` processes a JSON array. Its default concurrency is 1; `concurrency`
accepts 1–64. An empty array completes without work. Each agent item gets a
separate worker conversation. `repeat` is sequential: specify a positive `count`,
or `until` with a positive `max_iterations`. Agent repetitions retain one worker
conversation. `interval_seconds` optionally delays the next iteration after
completion; the delay uses persisted timestamps and survives restarts.

Internal workflow dispatch may detach loop tools. Native model calls wait when the caller
needs completion. Each `body` contains either `tool` and optional `args`, or
`prompt` with optional `agent`, `system_prompt`, and `reasoning_effort`.
`spawn_agent` accepts the same optional `reasoning_effort`. Workers default to the
first configured reasoning level (the lowest entry in Settings),
independently of the parent chat. An explicit choice is saved with the worker
conversation and restored on tool continuations and repeated iterations.
If that choice becomes unavailable, the worker falls back to the lowest current
level. An empty configured list omits reasoning effort. Nested workers default
to the lowest too, unless their caller supplies a choice. Direct tool bodies do not
add an extra agent run. Their results are recorded only after actual execution or tracked
external work finishes, even if that tool normally defaults to async.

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
while retaining failures in the final outcome. An async loop emits one aggregate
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
including background failure follow-ups. For conditional agent loops, `data.json` parses the final text
block after tool activity, so earlier progress text does not corrupt the JSON.
