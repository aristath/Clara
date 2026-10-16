# Conversation goals

Clara uses `goal_create`, `goal_update`, and `goal_complete` for substantive work.
Casual replies and a request only to change visible status need no goal.
Setting status expresses what Clara is doing; it does not finish the task.

## Persistence and context

Each persistent conversation has at most one open goal. The requesting user's
Markdown front matter `meta.goal` holds its objective, completion criteria,
progress, state, revision, and continuation settings. There is no new database
table, browser storage, separate scheduler, dashboard, or subgoal hierarchy.
Writes preserve the other session metadata. Goal IDs are conversation-scoped;
locked, archived, and missing conversations reject changes.

The chat loop refreshes the saved goal before every model step, within the normal
request budget. Context retains a recent rolling window; it never creates semantic
summaries or rewrites history. Older messages stay searchable in Markdown files.
Job summaries include at most twelve recent entries; full results remain in the
execution ledger, with recovery manifests and consumption records in chat files.
Current goal state, job outcomes, and the latest user instructions take precedence.
The goal context also includes up to twelve successful output-producing jobs,
with bounded asset/file references and IDs for retrieving full results. Later
status or search calls do not displace those outputs. This uses the saved
file-backed tool-job records, requires no extra model call, and does not depend
on `goal_update`.
Objective and criteria are immutable. If the user changes the intended outcome,
Clara cancels the old goal and creates a replacement instead of weakening success.

## Tools and states

- `goal_create(objective, done_when)` saves the intended outcome and verifiable
  completion criteria. Repeating the same open goal or original tool-call ID is
  idempotent. A different open goal must be finished or cancelled first.
- `goal_update(goal_id, progress?, status?, wait_for?, job_ids?, resolved_job_ids?)`
  records useful progress or changes state. States are `active`, `waiting`,
  `blocked`, `paused`, and `cancelled`. Non-active state changes need a reason in
  `progress`. Job waits default to current pending jobs; user waits require a
  newer real user message. Failed, cancelled, and unknown jobs can be resolved
  only with a progress note describing the inspected outcome or replacement.
- `goal_complete(goal_id, result)` records the verified outcome and is idempotent.
  Pending jobs and unresolved failed/cancelled/unknown jobs prevent completion.
  Subjective criteria still require Clara's judgment and evidence; the runtime
  does not grade the quality of the result.

All three controls execute immediately, subject to ordinary tool permissions.
They cannot be submitted asynchronously or wait behind job dependencies.

### Exact calls for Clara

Create a goal with a clear outcome and observable completion criteria:

```json
{
  "objective": "Create the requested image and deliver its saved attachment.",
  "done_when": "The generation job succeeded, its saved image is available, and the attachment has been returned."
}
```

Send this to `goal_create`; retain `data.goal.id` from the response. `objective`
and `done_when` are required nonempty strings, each at most 2000 characters.
All goal tools use the current persistent conversation; they do not accept
another session ID or a subgoal/parent selector.

After submitting an async tool job, wait on the **accepted Clara tool job ID**:

```json
{
  "goal_id": "id-from-goal-create",
  "status": "waiting",
  "wait_for": "jobs",
  "job_ids": ["accepted-tool-job-id"],
  "progress": "Generation was accepted; waiting for its existing job result."
}
```

`wait_for` defaults to `jobs` for a waiting goal. Omitted `job_ids` selects
pending jobs (or retains an existing job wait); explicit IDs must belong to the
goal. `wait_for`/`job_ids` are valid only with a waiting goal. For a real missing
user answer, use `status: "waiting"`, `wait_for: "user"`, and a progress note
describing the missing input. Do not simulate a dependency with a progress note
alone; keep doing runnable work.

When a failed/cancelled/unknown job has been inspected, a `goal_update` can list
it in `resolved_job_ids` with a progress explanation. This records the decision;
it does not turn the job into a success or prove that its external action never
happened. Check the outcome before starting a replacement. Both job-ID arrays
accept at most 100 IDs. `progress` and a completion `result` allow at most 4000
characters.

When the original criteria are satisfied, call
`goal_complete({"goal_id":"id-from-goal-create","result":"Describe the verified outcome and saved result references."})`.
Use `goal_update` for state changes, not `goal_complete` with an unfinished-task
explanation. A paused goal must first be resumed with `status: "active"` before
completion; completed/cancelled goals cannot be edited into a new objective.
These are Clara's application tools, separate from any coding agent's own goal
controls.

## Continuation and user control

Accepted work is linked durably through each saved job's `owner.goalId`. The normal
message queue checks saved job metadata once per second. A waiting goal resumes
when all selected dependencies become terminal, including failed/unknown outcomes
that need inspection. Completion-before-wait races are safe. Runnable saved goals
can also resume after an interrupted process without needing a browser.

Internal continuations use the file queue's `options.goalResume`; they create
assistant runs, never user transcript rows, and stay out of the queued-message UI.
Real user messages take priority and retain checkpoints for unfinished accepted
work. Completed actions do not suppress fresh user requests with the same arguments.
Job replay protection stays scoped to the current goal and excludes jobs explicitly
resolved after inspection, allowing deliberate replacements while protecting
unresolved unknown actions.
A stale continuation is discarded when the goal changes, pauses, or closes. An internal
failure records a blocker and does not hold later user messages behind a failed
queue entry. Ordinary user-message retry behavior is unchanged.

Waiting on user input resumes on a new persisted user message. Paused and blocked
goals need an explicit model state change following the user's instructions.
Pause holds queued jobs; running/external work may finish. Cancellation requests
cancellation of goal-owned jobs and does not undo completed actions. Pressing Stop
pauses the goal before aborting the current response. Normal server shutdown
retains restart recovery instead of treating shutdown as a user pause.
Clearing a conversation removes its saved goal and requests cancellation of pending
goal jobs. Deleting a conversation also requests cancellation of its goal jobs.

If Clara ends a response while the goal is active and has pending work, the runtime
records a job wait. If runnable work remains with no pending dependency, it gives
one corrective continuation. Ending again or only changing bookkeeping after that
reminder records a blocker and a visible unfinished notice. Real work resets the
reminder. Result inspection (`read_tool_result`, `loop_results`, and job status/wait tools)
counts as verification work rather than a status-only update.
Existing context, cancellation, and iteration limits still apply. Errors retain the
objective and record an interruption rather than claiming completion.

Source owners: [goal store](../src/lib/server/chat/goals.ts),
[goal tools](../src/lib/server/tools/goals.ts),
[chat execution](../src/lib/server/chat/execution.ts),
[message queue](../src/lib/server/chat/message-queue.ts), and
[tool exposure](../src/lib/server/chat/tool-exposure.ts).
