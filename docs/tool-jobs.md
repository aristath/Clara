# Tool execution and background jobs

Durable tool execution is shared by chat, contextual agent execution, and
tool-loop paths. This guide describes the committed implementation; deployment
state requires separate verification. [execution-policy.ts](../src/lib/server/tools/execution-policy.ts),
[policy data](../data/tools/execution.json), and [job service](../src/lib/server/tools/jobs/service.ts)
own the contract.

## Wait, async, and prerequisites

Operational schemas include an optional reserved `_execution` object:

```json
{ "_execution": { "mode": "wait", "depends_on": ["existing-job-id"] } }
```

`mode` is `wait` or `async`; unknown options and malformed prerequisites fail
validation. Defaults are tool-specific and may depend on arguments. Unclassified
tools default to wait. Email draft composition differs from sending/saving;
output-file operations may detach. Read the policy and schema before relying on a default.

Wait returns the completed result and permits a dependent reasoning step. Async
returns a runtime-owned accepted receipt with `job_id`; acceptance is not successful
completion. The job owns a separate cancellation signal, so ordinary chat completion
does not stop detached work. Use `tool_job_status`, `tool_job_wait`, or
`tool_job_cancel` for explicit follow-up. Cancellation cannot undo completed external actions.

`depends_on` accepts up to 100 existing job IDs in the user's ledger. Resource
keys serialize shared GPU/browser or per-user mail/phone work where configured.
Admission is persisted before acknowledgement; reusing a run/call identity with
different arguments is rejected. Do not resubmit an accepted action to poll it.

## Persistence, recovery, and delivery

The user's `.sessions.sqlite` owns `tool_jobs` and `tool_job_failures`. Jobs retain
owner/session/run, call identity, arguments, resource/dependency keys, result,
external operation references, timestamps, and delivery state. Statuses are
queued, running, pending, succeeded, failed, cancelled, or unknown.

[Executor](../src/lib/server/tools/jobs/executor.ts) and
[backend](../src/lib/server/tools/jobs/backend.ts) distinguish local completion
from external phone/email/research acceptance. Startup recovery reconciles
persisted state; uncertain actions are not treated as completed success.
The one-second supervisor polls and delivers terminal results.
[Chat delivery](../src/lib/server/chat/tool-job-delivery.ts) attaches owned
assets/results to the originating conversation; the
[failure outbox](../src/lib/server/chat/tool-job-failures.ts) supports later failure handling.

Use [storage](storage.md), [tools](tools.md), and [chat](chat.md) for ownership,
discovery, and transcript contracts. Backend-specific cancellation limits still
apply, including already-running native image inference.
