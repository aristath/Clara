# Markdown action storage

This is an operator reference. Clara observes actions through the normal
[job tools](tool-jobs.md); routine execution does not require editing storage.

## Ownership

A chat-originated action is an `action` block inside its source message in the
chat's single [Markdown document](markdown-chats.md). Work accepted before a
message exists can temporarily live in a chat-level action block.

A standalone media generation owns `users/<user-id>/actions/<action-id>.md` while
pending or awaiting result handoff. It uses exactly the same action format.
Uploaded assets need no action record. Media metadata may reference an originating
chat, but that reference is optional. Playbook execution and unrelated automation
state retain their own owners.

## Records

Each action has stable identity, capability/call identity, inputs, status,
necessary routing and execution information, external handles when relevant,
and an understandable outcome with asset references. Structured fields use one
compact JSON header; outcome text is ordinary Markdown immediately below it or in the referenced original result part.
Inputs are named `input`, structured outputs `outcome`. On handoff, matching original call/result fields become hash-checked references instead of duplicate payloads; typed result readers reconstruct those fields exactly. Summaries derivable from
these fields are rebuilt when read. Temporary workflow progress and child
outcomes remain only while their parent needs them.

The underlying runtime can project typed arguments/results and scheduling
metadata from this record. It does not create per-job metadata, argument, result,
allocation, journal or backup files. Private files use mode `0600` and directories
`0700`. Symlinks and non-regular files are rejected.

All stores for a profile share one synchronous writer, including during module
reloads. Status, owner, call identity, resource and delivery indexes are rebuilt
in memory. Active polling excludes archived outcomes. Global resource admission
is withheld when unreadable action state could conceal a reservation.

## Admission, completion and recovery

Admission is atomically committed before an action can execute or be acknowledged
as accepted. Starting and completing work update the owning Markdown document.
A terminal outcome and any required failure event are published together. Atomic
replacement keeps the previous committed state intact if publication fails.

After handoff, a chat keeps the action's inputs and understandable outcome in its
own history. Canonical iteration metadata and results stay readable after
retirement. Temporary execution checkpoints/resources/dependencies are removed.
A standalone completed generation retires its execution record after its output
has reached the media library. Waiting callers receive the typed result first;
an unfinished parent retains any child data it still needs. Necessary result
continuations remain pending until acknowledged.

A result-save failure retries persistence with the returned outcome in memory;
it never executes the action again. Delivery retries likewise do not regenerate
media or repeat an external effect. Restart resumes provably resumable work;
started actions with unprovable effects become `unknown`. External handles remain
the authority for polling and cancellation.

`job:ID:result`, `job:ID:arguments` and `job:ID:record` resolve through the owning
action. `loop:` and `checkpoint:` handles use retained progress/checkpoints while
needed. Ownership checks continue to apply. Exact non-ledger overflow results
live as result blocks in their owning chat rather than separate files.

If a source message is reverted, its unfinished actions retain only cancellation
state until they stop. Deleting a conversation waits for active actions to cancel or settle before
physically removing its file. Completed action payloads, messages, notes, queue
receipts and follow-ups are removed with that file; no hidden deleted-chat record
is retained. A failed cancellation leaves the original file available for retry.
