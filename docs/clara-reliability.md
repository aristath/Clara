# Clara's actions, memory and continuity

Songya owns long-term memories, identities and their connections. Successful MCP
writes return durable receipts; accepted retries reuse the same invocation identity.

## What the harness keeps

Native calls wait for their actual results before continuation. Failures and
unknown outcomes return for consideration. Cancelled work does not resume, and
durable result delivery remains idempotent. A private thought session finishes
when its finishing tool archives it. The runtime executes at most one native
tool call per model step.

The Songya MCP family and conversation-note family stay available once used,
including during repair and read-back. Chat tools retain the operations actually used.

The original current request remains available after a short continuation such as
Proceed. The existing conversation note reloads outside compaction, including
after restart. Clara can record context, decisions and judgments there; execution
results remain actual runtime observations rather than progress reports she must
reconstruct herself.

`next_chat_message` snapshots original user messages and persists one reading
position per conversation. It retains a selected source conversation, pages long
messages, detects changed sources and replays an invocation without advancing
twice. Later audit messages do not enlarge its target. The note includes its
reading position; that position never claims a message was verified or saved.

## Context and tools audit

The generated [inventory](tool-catalog.md) covers built-in and contextual
capabilities. Configured MCP services advertise their permitted tools at runtime.
External services retain their domain contracts and permissions.

The audit applied these decisions across that surface:

| Surface                                       | Decision                                                                                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every built-in and MCP schema                 | Wait for every tool result; remove execution modes while retaining resource and prerequisite coordination.                                                              |
| Memory                                        | Use Songya MCP for connected memories and shared identities.                                                                                                            |
| Conversation and working notes                | Keep exact ID retrieval and archive tools; add a reader with an internal bookmark rather than model-managed offsets. Reuse the existing conversation note.              |
| Files, shell and scratchpads                  | Keep paths and write content explicit. Wait for native results; do not invent missing write content.                                                                    |
| Images, video, voice, presence and display    | Keep expressive choices and existing generation capabilities. Native tools use ordinary durable execution and results.                                                  |
| Events, todos, automations and administration | Retain domain choices and advanced concurrency contracts. Restore TODO descriptions, event metadata, and operational context safeguards from before the simplification. |
| Playbooks, agents and loops                   | Keep delegation and workflow inputs. Restore the original 100-step overall chat limit; each tool call waits for completion.                                             |
| Identity and permissions                      | Keep reviewed identity publication, ownership and explicit denials. Retain the original tool-intent guard, its editable notices, Settings controls and runtime checks.  |
| External MCP services                         | Keep meaningful service arguments and existing descriptions. Await their results without changing another service's API.                                                |

The existing argument normalizer remains responsible for clear representations.
No missing write
content or intended side effect is guessed.

## Compaction and recovery

Individual-message incremental compaction and its minimal prompt remain intact.
Deterministic projection removes reasoning notices, combines calls and outcomes,
and retains stable result IDs. A visible action refers back to its original call,
not independently shortened adjacent prose. Old cache markers refresh from source
without another model request; existing text summaries remain usable.

Only older proven pre-execution rejections followed by a matching successful
repair can disappear from context. Recent, unresolved and uncertain outcomes
remain. Recalled memory text appears once at its latest relevant source, and a
context-free continuation does not independently recall unrelated memories.
Canonical chats, underlying reminders, events and saved evidence are preserved.

The original short, escalating output-loop recovery messages are restored. The
default permits ten retries;
the strongest stopping message is reserved for the final retry. The detector's
existing repetition thresholds remain unchanged. The uncalibrated repeated-read
hard stop is removed; the original 100-step run limit is restored. The current
request and conversation note remain available independently of recovery wording.
