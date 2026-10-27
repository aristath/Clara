# Clara's actions, memory and continuity

Clara uses one ordinary action path: inline elements request the actions they
represent, and their results establish what happened. New memories use
`<remember>`. The memory group provides search, read, update and deletion; the
separate memory-details group retains structured records, labels and relationships.
The original configurable tool-intent guard checks claimed actions against inline
elements or tools. There is no conversation goal lifecycle.

## What the harness keeps

Memory saves and requested work return results for another reasoning step.
Successful presence, sound, speech, status and inner-thought actions stay quiet;
failures and unknown outcomes return. Results from one generation are collected
together. Continuing does not require another visible reply. An identical action result already
delivered in the same continuation chain does not trigger another generation. Cancelled work does
not resume, and durable delivery remains idempotent. Native calls wait for their
actual result. The runtime enforces the original limit of one native tool call per model step.

`memory_read()` can read back the single confirmed save in the current response.
An explicit ID selects another memory. Missing, ambiguous or uncertain saves
never supply an inferred ID. The harness retains hashes after search/read so
ordinary updates and deletion keep concurrency protection without exposing hashes
as model parameters. The small memory and conversation-note families stay available once used, including during repair and read-back. Chat tools retain only the operations actually used. An advanced record caller retains its explicit contract.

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

Ordinary memory capture attaches relevant original user wording. During backfill,
the selected original supplies the evidence. Corrections retain earlier accounts,
context references and execution provenance. Exact names, feelings and uncertainty
survive alongside Clara's summary. Private runtime openings cannot be attached as
human testimony; her reflections and interpretations remain separate.

## Context and tools audit

The generated [inventory](tool-catalog.md) covers all 138 built-in/contextual
capabilities. The live pre-release catalogue also exposed 127 MCP tools across
EMY, Firefox, SearxNG, Sentinel, Wallet and Weather, with all six sources available.
External services retain their domain contracts and permissions.

The audit applied these decisions across that surface:

| Surface                                       | Decision                                                                                                                                                                           |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every built-in and MCP schema                 | Wait for every tool result; remove execution modes while retaining resource and prerequisite coordination.                                                                         |
| Memory                                        | Give ordinary operations direct arguments; move structured filters, full records, vocabulary and graphs into memory-details. Preserve internal compatibility and existing denials. |
| Conversation and working notes                | Keep exact ID retrieval and archive tools; add a reader with an internal bookmark rather than model-managed offsets. Reuse the existing conversation note.                         |
| Files, shell and scratchpads                  | Keep paths and write content explicit. Wait for native results; do not invent missing write content.                                                                               |
| Images, video, voice, presence and status     | Keep expressive choices and existing generation capabilities. Inline execution owns backend selection, receipts and quiet success policy.                                          |
| Events, todos, automations and administration | Retain domain choices and advanced concurrency contracts. Restore TODO descriptions, event metadata, and operational context safeguards from before the simplification.            |
| Playbooks, agents and loops                   | Keep delegation and workflow inputs. Restore the original 100-step overall chat limit; each tool call waits for completion.                                                        |
| Identity and permissions                      | Keep reviewed identity publication, ownership and explicit denials. Retain the original tool-intent guard, its editable notices, Settings controls and runtime checks.             |
| External MCP services                         | Keep meaningful service arguments and existing descriptions. Await their results without changing another service's API.                                                           |

The existing argument normalizer remains responsible for clear representations.
Ordinary memory tools reject unknown fields with a concise signature correction;
advanced `memory_query` also accepts a plain search string. No missing write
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
default permits ten retries, configurable with `CLARA_LOOP_GUARD_MAX_RETRIES`;
the strongest stopping message is reserved for the final retry. The detector's
existing repetition thresholds remain unchanged. The uncalibrated repeated-read
hard stop is removed; the original 100-step run limit is restored. The current
request and conversation note remain available independently of recovery wording.

## Historical measurements

These measurements describe the original simplification experiment before the
restoration. They are not measurements of the current templates or evidence for
the recovery retry default.

A controlled comparison used the same synthetic identity, conversation note,
reader position, ten reminders and calendar occurrence against the starting
revision `d145d856`. It deliberately included long descriptions and sync metadata
like those observed in the investigated session. These figures isolate context
composition; they are not an inference-speed or model-quality benchmark.

| Projection                                                    |        Before |         After |
| ------------------------------------------------------------- | ------------: | ------------: |
| Rendered leading context                                      |  30,848 bytes |   4,333 bytes |
| Reminder context                                              |  16,291 bytes |     371 bytes |
| Calendar context                                              |   2,479 bytes |     114 bytes |
| All 138 schemas, isolating removal of scheduling augmentation | 255,516 bytes | 190,231 bytes |
| Machine markers over the unchanged investigated archive       |   379 markers |   126 markers |

The controlled after-view retains reminder IDs/titles, event time and description,
conversation note, reader position and original-message retrieval instructions.
Underlying descriptions and calendar metadata remain stored. The canonical
archive was read only and compared unchanged after measurement. The marker
comparison preserves useful results and references; it does not claim the whole
captured model request was replayed identically.

The opt-in [live model scenarios](../src/server/clara-simplification.live.e2e.ts)
exercise capture/read-back/correction and traversal of compacted history followed
by Proceed, using isolated Core data. Set `CLARA_LIVE_MODEL_URL` to the configured
OpenAI-compatible endpoint and run that file with the e2e configuration. Ordinary
repository tests do not contact a live model. Small model trials establish the
observed cases, not a guarantee that Clara will never make another mistake.
