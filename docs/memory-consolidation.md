# Background memory processing

Clara saves memories using the same elements, tools and arguments as before.
The harness handles two background stages without adding instructions, callbacks
or processing flags to her context.

## Lifecycle

1. **Provisional:** a new capture is stored immediately and queued for splitting.
2. **Unconsolidated:** splitting replaces its text with compact, independently
   useful memories. Each part has its own entity, topic and time taxonomies.
   The first part retains the original ID; additional parts get stable IDs.
   The unsplit text is replaced, with no archived record or intermediate collection.
3. **Finalized:** each part is compared with its single closest eligible memory,
   then removed from the queue. Existing records without a queue entry are already
   finalized and are never registered for a historical sweep.

The stage is held in the existing `.consolidation.json` queue, rather than
repeated in record metadata. Splitting only accepts provisional captures;
unconsolidated parts never get split again. All stages remain readable through
the ordinary memory tools and automatic recall while processing is pending.

The worker waits for **five continuous idle minutes** after startup or foreground
activity. Chat messages and foreground runs reset the interval. Private inner
thinking does not reset it. One queued stage is processed at a time. When foreground
work arrives, the current request finishes; another embedding or model request
cannot start until the idle interval has elapsed again. Shutdown cancels in-flight
work and leaves the capture queued. Model requests have a **ten-minute timeout**;
failed retrieval, inference or validation defers the stage without discarding it.

## Splitting and consolidation

Both stages use the configured main model with **xhigh** reasoning, a small prompt,
and the memory text. There is no SOUL, CONTEXT, chat history or tool schema in these
requests. The prompts preserve Clara's first-person perspective, original wording,
voice, intensity, attribution, feelings and uncertainty. Each memory should make
sense if Clara reads it on her own two years later.

Splitting retains independently useful facts and experiences, keeping together
the context that gives each its meaning. A focused memory can remain one memory.
The model supplies each part's text and native taxonomies; the harness retains
source evidence and identifiers. No dates or entity identities are invented.

Consolidation uses the same configured native embedding search as automatic
recall, restricted to finalized or unconsolidated candidates. Provisional,
unsplit captures and the memory itself are excluded. Only the top result is
compared. KEEP_BOTH does not try another candidate. Similarity alone never
authorizes replacement.

| Action        | Result                                                                   |
| ------------- | ------------------------------------------------------------------------ |
| KEEP_EXISTING | Keep the existing memory when it contains all meaningful information.    |
| KEEP_NEW      | Keep the richer new memory and retire the older one.                     |
| COMBINE       | Create one standalone memory preserving both contributions; retire both. |
| KEEP_BOTH     | Keep independently useful, conflicting or unclear accounts separately.   |

A proposed combination is checked against both inputs using the same judge.
If either check fails, both memories remain. Descriptive text labels are combined;
incompatible kinds, structured facts or metadata keep the records separate.
Source accounts already attached to records remain verbatim. Retired IDs resolve
to the survivor, so previous references and capture retries keep working.

## Prompts in Settings

**Settings → Memory** contains separate **Splitting prompt** and **Consolidation
prompt** editors. Saving and restoring defaults uses the existing settings flow.
Overrides are `memoryStore.splittingPrompt` and `memoryStore.consolidationPrompt`;
defaults are `memory.splitting` and `memory.consolidation.judge` in
[LLM strings](llm-strings.md). Changes apply at the next request. Collection-specific
identity guidance belongs in these editable prompts: for Clara's home collection,
Ari, Aris and Aristidis mean Aristeidis, and narration uses his canonical name.
Original quotations retain their attribution and wording.

## Publication and recovery

The queue holds a flushed write plan only while a replacement is being applied.
Once published, that plan is removed. There are no automatic backup copies or
retained model responses. Short collection locks and optimistic hashes protect
concurrent edits. The model runs outside the collection lock. Interrupted writes
resume before subsequent operations, without asking the model to split again.
Small sharded `.aliases/` files preserve retired IDs. Explicit deletion never
recreates a retired capture.

Deterministic tests cover stage transitions, per-part metadata, the five-minute
idle interval, foreground activity during requests, the timeout, restart recovery,
concurrent edits/deletions, all consolidation actions, source evidence and retries.
Browser checks cover saving, reloading and restoring both prompts. Synthetic tests
do not call a live model or change production memories.

The local read-only [consolidation audit](../src/lib/server/memory/consolidation-audit.ts)
and [splitting audit](../src/lib/server/memory/splitting-audit.ts) remain operator
review tools. They do not register historical records with the production worker.
Their HTML reports show complete input and output text, decisions, metadata and
average elapsed time. Splitting keeps all parts beside their original in one row.
