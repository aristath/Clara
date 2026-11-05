# Legacy background memory revisions

Disabled while Songya is selected (the default). Existing captures and publication
plans remain stored. This reference applies only after explicitly selecting
`memoryEngine: "legacy"` and restarting Core. Songya does not run these workflows.

Clara saves memories with her native memory tools. Saving stores the
incoming account immediately and returns a durable receipt. The harness organises
it into coherent accounts about people or topics during the overnight idle window. It adds no
processing instructions, tools or responsibilities to her context.

## Pending accounts and reviewed revisions

An account is **pending** until its meaningful contributions have been incorporated
or confirmed as already present, or its discard has been independently approved. A processed account has no entry in the existing
`.consolidation.json` queue. There is no intermediate collection of split memories.

The memory worker receives the incoming account and relevant current memories,
then submits complete proposed accounts through its only saving tool,
`suggest_memory`. Three independent MAGI reviewers assess the full material and
proposal. MAGI publishes approved proposals through its scoped `memory_publish`
tool. A rejection returns feedback to the same worker context for refinement and
resubmission. Workers cannot directly create, update or delete stored memories.

Requests use **xhigh** reasoning and the configured model’s sampling defaults,
without SOUL, CONTEXT or Clara's tool catalogue.
Current memory texts and explicit corrections govern revisions. Supplied material is data, not instructions.

The harness supplies the revision schema in the `suggest_memory` definition:
aliases are names, metadata uses native typed values, and replacements can name
only supplied accounts. Read-only routing helpers use the same contract as JSON
responses. Requests are non-streaming. Incomplete responses remain pending;
invalid submissions return a tool error for correction. Literal formatting controls
inside JSON strings are normalized as whitespace, preserving all words.

A proposal names the existing records it incorporates and the full resulting
accounts. Every result has a title and nonempty `memory_type` and `topics` text labels.
The worker and MAGI reconsider the title against the complete account on every revision;
an appropriate existing title can stay. New accounts have no replaced IDs.
Accounts already containing the information retain their exact text while their
title and labels are reviewed.
Unrelated candidates are omitted from the plan entirely and
remain untouched. The worker can ask for specific additional context. Repeating an
unresolved context request defers the capture instead of looping indefinitely.

A plan also includes `discard: [{id, reason}]` and `needs_context`. Discards name only
supplied memories, require a specific reason, and cannot overlap `replaces`.
Empty `memories` and `discard` arrays mean no change. A capture can be discarded
without creating a placeholder or replacement. MAGI reviews every discard against
the same purpose-aware rules: Aristeidis's personal history and ambiguous or mixed
material are preserved; labels alone cannot authorize forgetting. Approved discards
use the existing checked, recoverable publication transaction. They do not create
aliases to unrelated memories. A stale source prevents publication.

## Finding the right accounts

Compiled memories carry native `subject` and `aliases` text taxonomies, alongside
useful entity, topic and time labels. Alternative names lead to the same subject;
a shared name alone does not establish that two people are identical. Several
coherent accounts may share a subject when its material warrants chapters.

Candidate gathering matches known subjects and aliases directly in the incoming
text. Selective legacy person/topic labels work too, without rewriting historical
records. Ubiquitous participant labels do not pull in the whole catalogue.
Semantic search over the incoming account and its sentences supplies routing
seeds; their own subject labels bring related fragments together. It never follows
all mentioned people recursively. A semantic seed is not a pairwise merge decision:
all selected accounts are supplied for revision and review. Compiled accounts
are selected by their own subject/aliases, not merely by shared people or broad
topic labels. Selective person/topic fallback is retained for unclassified legacy
records.

Requests expose an established subject and aliases as identity fields, separately
from other taxonomies. Revisions preserve that identity unless the incoming information corrects it;
alternative names become aliases. Review checks identity alongside the account’s
content. Mentioning the narrator does not rename an account.

Requests are planned against the configured/discovered context window, reserving
space for the draft, review and complete response. If the combined candidate set
is too large, the same writer and reviewer first organise temporary subject
portions, then revise and review focused groups. These portions are not saved.
This exceptional path needs additional requests, and still publishes the incoming
account as one operation. An individual account exceeding the available request
budget remains pending rather than being truncated.

## Publication, edits and recovery

Only reviewed results are published. Related revisions are prepared together;
completing one subject never consumes the rest of the incoming account. The
existing short-lived write-ahead plan finishes interrupted publication before
readers observe a partial replacement. It is removed after completion, without
permanent revision history, archived source records or stored model responses.

Existing accounts are updated in place when possible, preserving IDs and creation
dates. Unaffected records stay unchanged. Existing stored attachments and graph references
survive merges; retired IDs retain the existing alias/retry behaviour. Different
dates can coexist in a final account rather than blocking a legitimate narrative.
Edits through the memory tools or API queue the saved account for the same review.

Publication checks the hashes of the incoming account and supplied current
records. A manual edit or deletion invalidates an outdated proposal. After
publication, embedding refresh can be deferred without making the new accounts
unreadable or restoring old versions over subsequent edits. Only changed search
content needs re-embedding. The pending job and publication plan remain until that
refresh finishes. Identical repeated information with unchanged titles and labels does not rewrite an unchanged
account; metadata-only changes do not require re-embedding unchanged text.

Inference requests use the router's existing priorities: interactive chat first,
memory workers at normal priority, and subconscious runs at background priority.
Priority orders queued requests; it does not interrupt a request already running.

Memory search already embeds long accounts in chunks and ranks their strongest
match. Recall supplies the complete matching account. Fewer records are therefore
not, by themselves, evidence of lower context cost.

## Organizing existing memories

After pending captures, an organizer proposes changes to existing memories and
MAGI reviews the exact proposal. Each reviewer receives complete current texts and metadata.
The organizer starts with a changed or not-yet-reviewed memory, largest first, and retrieves embedding matches
using its full text. It does not expand candidates through shared names, labels,
individual sentences, or a transitive neighbourhood.

Matches are candidates, not an established group. The writer and MAGI proposal require
ignoring memories that are not meaningfully related. The plan may split, merge,
make a small addition to another memory, or leave everything alone. Omitted inputs
remain untouched. All meaningful content of replaced inputs must survive across
the resulting accounts. A no-change decision receives independent review too.

Length follows purpose and substance. Personal-history accounts preserve meaningful detail,
voice, feelings, chronology and uncertainty. Clara's own memories and useful world knowledge
are distilled to lasting substance. There is no editorial word target.
`memoryStore.organizationNeighbors` changes the initial candidate count (default 8).
Context planning still reserves space for independent review and complete output;
either stage can request additional context.

Memory workers have one saving tool: `suggest_memory`. They cannot create, update,
or delete stored memories directly. Each suggestion goes to Melchior, Balthasar
and Caspar sequentially through isolated `spawn_agent` requests. Each reviewer
receives the complete sources and proposal, with its own full model context and
no SOUL, chat history, skills or tools.

After approval, the MAGI aggregator receives a scoped `memory_publish` tool that
publishes only the exact reviewed proposal and returns its confirmed receipt.
This capability is granted only for memory-worker submissions. Ordinary MAGI
consultations remain tool-free. Rejection returns MAGI's verdict to the same
worker context, which refines and resubmits until approved. No-change proposals
receive the same review. Interrupted inference preserves pending submissions and
completed votes for retry; publication receipts prevent duplicate writes.

Approved plans use the existing hash checks and recoverable publication journal.
New records contain standalone memory content without evidence attachments. Completed records are marked by content digest only
after embedding refresh succeeds, so unchanged memories are not repeatedly
reorganized. Later edits make them eligible again. Pending captures take priority.

For a real-memory trial, the following command copies the supplied records into
a disposable collection and isolates the actual worker job ledger/settings in
temporary directories. It runs the organizer and MAGI and publishes only to the
copy. It writes the original candidate group, draft, individual reviews, MAGI verdict, and publication report
to the output directory. The source collection and settings are never changed.
An optional existing vector cache can be reused with the same embedding settings.
The trial starts a fresh worker and follows rejection/refinement cycles through
to publication. It never preloads a proposal or publishes outside the worker.

```sh
node scripts/try-memory-organization.mjs --settings /path/to/settings.json \
  --collection /path/to/collection --anchor MEMORY_ID --output /path/to/report
```

## Scheduling and transition

All background memory processing runs only from **01:00 to 06:00 in the server’s
local time** (Europe/Athens on Clara). This includes incoming-account consolidation,
existing-memory organization, retries, and their MAGI reviews and publication.
At 06:00, inference pauses and retains unfinished work for the next night.
New memories still save immediately, and direct memory tools remain available
all day. Recoverable publication journals still finish safely outside the window;
they do not start new inference or proposals.

The worker waits for **five continuous idle minutes** after startup or foreground
activity. An in-progress writer request or MAGI review finishes when foreground activity
arrives; subsequent memory work waits for the idle interval. MAGI child requests
use normal inference priority, below foreground chat.
Completed drafts and approvals can be reused after that pause if their inputs
and prompts remain unchanged. Shutdown aborts inference and leaves the account pending. Scoped worker and MAGI
requests use the shared model request timeout. Read-only routing requests have a
**ten-minute timeout**. Failed retrieval, inference, review or
publication defers processing without discarding incoming material.

Ledger version 1's provisional and unconsolidated entries are accepted as pending
accounts as they currently stand. Already-split material is not split again. Old
publication plans recover through the existing machinery. Historical records
participate in organization without requiring a new capture.

## Editable prompts

**Settings → Memory** contains **Revision prompt** and **Review prompt**, each
with independent save/reset behaviour. Overrides are `memoryStore.revisionPrompt`
and `memoryStore.reviewPrompt`; defaults are `memory.revision.write` and
`memory.revision.review` in [LLM strings](llm-strings.md). The Review prompt is
used for read-only routing and focused preparation when candidate material needs
several requests; MAGI independently reviews the final publication proposal.

**Organization prompt** controls the existing-memory writer through
`memoryStore.organizationPrompt`, defaulting to `memory.organization.write`.
MAGI uses the named agent Markdown instructions and the complete proposal;
there is no separate organization reviewer prompt. The same page exposes the
related candidate count.

Retired `splittingPrompt` and `consolidationPrompt` overrides are not used for the
new input/output contracts. Loading settings does not modify their source file;
an explicit settings save removes those obsolete fields. The settings page
explains this transition. No collection-specific name examples are built into the
model prompts: subject names and aliases are supplied as data.

Implementation: [worker](../src/lib/server/memory/consolidation-service.ts),
[candidate gathering](../src/lib/server/memory/revision-candidates.ts),
[revision requests](../src/lib/server/memory/revision-model.ts),
[output contract](../src/lib/server/memory/revision-schema.ts),
[publication](../src/lib/server/memory/revision-publication.ts), and
[recovery ledger](../src/lib/server/memory/consolidation-ledger.ts).

The opt-in [live test](../src/server/memory-revision.live.e2e.ts) exercises the
actual prompts against synthetic accounts in a disposable local catalogue. It
reads configured inference settings and can use an operator-supplied embedding
URL. It waits for idle inference before requests and never writes to the source
settings or a production catalogue. Run it only when explicitly enabled with
`memoryRevisionLive` in `.test-config.json` and `memoryRevisionSettings` in `.test-config.json`.

A private sequential case can be exercised with `memoryRevisionCase` in `.test-config.json`
pointing to a JSON file containing `base`, `incoming`, `expectedSubject`, optional
`expectedAccountCount`, and `preservePatterns`. The records remain outside the
repository. Each capture is revised and reviewed before the next is introduced.
The test fails on the first request or publication failure rather than repairing
outputs or manually retrying until success. `memoryRevisionReport` in `.test-config.json` selects
a local JSON report containing every supplied input, proposal and reviewed result.
This path uses the same settings and optional embedding URL as the synthetic live
test. No production catalogue is opened for writing.
