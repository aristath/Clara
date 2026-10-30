# Background memory revisions

Clara saves memories with her existing elements and tools. Saving stores the
incoming account immediately and returns a durable receipt. The harness organises
it into coherent accounts about people or topics while she is idle. It adds no
processing instructions, tools or responsibilities to her context.

## Pending accounts and reviewed revisions

An account is **pending** until its meaningful contributions have been incorporated
or confirmed as already present. A processed account has no entry in the existing
`.consolidation.json` queue. There is no intermediate collection of split memories.

The ordinary path uses two isolated main-model requests:

1. **Revision:** receive the incoming account and relevant current memories, and
   propose complete accounts with titles and metadata. Organise subjects, incorporate new
   information, remove repetition and reconcile corrections together.
2. **Review:** receive the same incoming and current accounts plus the proposal.
   Repair omissions, overlooked subjects and incorrect no-change decisions, while
   preserving wording, feelings, attribution, chronology and uncertainty.

Both use **xhigh** reasoning and the configured model’s sampling defaults, without SOUL, CONTEXT or Clara's tool catalogue. The harness does not force greedy decoding with temperature zero.
Current memory texts are authoritative. Old original accounts remain evidence;
they are not re-imported to restore information removed through later edits.

The harness supplies a JSON schema for the output: aliases are names, metadata
uses native typed values, and references can name only the current accounts
supplied to that request. Both stages use the same contract. The contract is also
included as `output_schema` in the model-visible input; decoder constraints alone
do not teach every provider’s model the required format. Its tokens are included
in request planning. The configured inference provider must support
JSON-schema responses. Requests are non-streaming, so proxy stream recovery cannot
join an unfinished answer to a replacement answer. A missing final answer, interrupted
response or invalid proposal stays pending; it is never
published as a successful revision. Replies are parsed without reconstructing or
repairing their contents, then checked against the full record contract.

A proposal names the existing records it incorporates and the full resulting
accounts. Every result has a title and nonempty `memory_type` and `topics` text labels.
Both stages reconsider the title against the complete account on every revision;
an appropriate existing title can stay. New accounts have no replaced IDs.
Accounts already containing the information retain their exact text while their
title and labels are reviewed and the incoming evidence is attached.
Unrelated candidates are omitted from the plan entirely and
remain untouched. Either request can ask for specific additional context. Repeating an
unresolved context request defers the capture instead of looping indefinitely.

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
dates. Unaffected records stay unchanged. Source evidence and graph references
survive merges; retired IDs retain the existing alias/retry behaviour. Different
dates can coexist in a final account rather than blocking a legitimate narrative.
Edits through the memory tools or API queue the saved account for the same review.

Publication checks the hashes of the incoming account and supplied current
records. A manual edit or deletion invalidates an outdated proposal. After
publication, embedding refresh can be deferred without making the new accounts
unreadable or restoring old versions over subsequent edits. Only changed search
content needs re-embedding. The pending job and publication plan remain until that
refresh finishes. Identical repeated information with unchanged titles and labels does not rewrite an unchanged
account; new source evidence can still be attached without re-embedding its text.

Inference requests use the router's existing priorities: interactive chat first,
memory workers at normal priority, and subconscious runs at background priority.
Priority orders queued requests; it does not interrupt a request already running.

Memory search already embeds long accounts in chunks and ranks their strongest
match. Recall supplies the complete matching account. Fewer records are therefore
not, by themselves, evidence of lower context cost.

## Scheduling and transition

The worker waits for **five continuous idle minutes** after startup or foreground
activity. An in-progress request finishes when foreground activity arrives; no
subsequent model or embedding request starts until the idle interval has elapsed.
A volatile draft can be reused after that pause if its inputs and prompts remain
unchanged. Shutdown aborts inference and leaves the account pending. Each model
request has a **ten-minute timeout**. Failed retrieval, inference, review or
publication defers processing without discarding incoming material.

Ledger version 1's provisional and unconsolidated entries are accepted as pending
accounts as they currently stand. Already-split material is not split again. Old
publication plans recover through the existing machinery. Historical records are
not automatically queued for a sweep; relevant records participate when new
information arrives.

## Editable prompts

**Settings → Memory** contains **Revision prompt** and **Review prompt**, each
with independent save/reset behaviour. Overrides are `memoryStore.revisionPrompt`
and `memoryStore.reviewPrompt`; defaults are `memory.revision.write` and
`memory.revision.review` in [LLM strings](llm-strings.md).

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
