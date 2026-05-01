# Codebase Review

A SvelteKit personal AI assistant (workflows + chat + scheduler) backed by an OpenAI-compatible local LLM. ~10.4k LoC across 99 source files.

`npm run check` is clean (0 errors/warnings); `npm test` passes 219/219 across 36 test files.

This document lists verified issues, ordered by impact. Bugs first, then quality issues.

---

## Bugs / correctness

### 1. Chat run finishes as `"done"` after hitting `MAX_TOOL_ITERATIONS`

`src/routes/api/chat/+server.ts:318-322` emits an `__ERROR__:` chunk and `break`s out of the tool-call loop, then falls through to compaction and `finishRun(run, "done")` at line 458. The user sees the error sentinel in the stream, but the run is recorded as successful and the partial assistant content is persisted as a normal message.

**Fix:** set a flag when MAX_TOOL_ITERATIONS is exceeded, and pass `"error"` (with a message) to `finishRun` instead of `"done"`.

### 2. `compactConversation` ignores the abort signal

`src/routes/api/chat/+server.ts:160-166` — the compaction `client.chat.completions.create({...})` call has no `{ signal }` second argument. A user pressing Stop after compaction starts can't cancel that LLM call.

**Fix:** thread `signal` into `compactConversation` and pass `{ signal }` to the underlying call.

### 3. Workflow `shell` step rejects on any non-zero exit

`src/lib/server/shell.ts:11-18` calls `execAsync` without a try/catch, so any non-zero exit rejects the promise → the executor's catch (`executor.ts:559`) emits a `node:error` and aborts the rest of the workflow.

The LLM-callable `run_shell` tool in `tools.ts:131-138` uses `runExec`, which catches the rejection and returns `{ stdout, stderr, exitCode }` as text. So a workflow `shell` step running e.g. `grep` (exit 1 on no match) crashes the workflow, while the same command via the LLM tool returns a useful result.

**Fix:** make `runShell` mirror `runExec` (capture stdout/stderr/exit-code regardless), or add an `allowNonZeroExit` flag on the shell step.

### 4. `registry:truncated` event is silently ignored by the UI

`src/lib/server/run-registry.ts:32-40` emits `{ type: 'registry:truncated', dropped: N }` on reconnect when more than 1000 events have accumulated. `WorkflowBuilder.svelte:455-468`'s `handleEvent` switch has no case for it — the event is dropped.

**Fix:** render the truncation as a banner ("⚠ N events dropped — reconnected mid-run") or remove the synthetic event.

### 5. Reconnect to a running workflow misses live token output

`src/lib/server/run-registry.ts:32` deliberately excludes `node:token` events from the stored event list (only forwards them to live listeners). A client that reconnects to an in-flight step sees `node:start` but no streamed text until `node:complete` fires. Combined with the `live-output` panel in `WorkflowBuilder.svelte:573-577`, this makes a long-running step look frozen after a reload.

**Fix:** keep a small ring buffer of recent token chunks per step (e.g. last 4-8 KB) and replay them on reconnect.

### 6. `runParallelLoop` worker exceptions don't reach the UI

`src/lib/server/executor.ts:247-249` catches per-iteration exceptions inside the worker and only logs to `console.error`. The iteration's result becomes the default `""`, no `node:error` event is emitted to the UI.

In practice `executeSteps` catches step errors itself and emits `node:error`, so this catch is a backstop — but when it fires (e.g. an unexpected throw outside a step's try-block) the failure is invisible to the user.

**Fix:** push a synthetic `node:error` event into `pending` from the worker catch.

### 7. Loop iteration outputs are discarded — no way to fan in

`src/lib/server/executor.ts:539-549` deliberately stores only `Completed N iterations` as `outputs.get(loopId)`, and the per-iteration output array is computed then `void`-discarded. The comment says iterations should "already be captured by their own steps (via memory tools, etc.)".

This leaves no in-process way to feed loop results into a downstream condition or summary step. Templates like `{{loop-id.output}}` resolve to a meaningless count. This relates to ISSUES.md item #4 ("research-macro loop ran only 1 iteration … produced no useful output").

**Fix:** store at minimum a per-iteration summary, e.g. `Completed N iterations:\n- 0: <first 200 chars>\n- 1: …`, so subsequent steps can branch on real data without an external memory tool.

### 8. `repairJson` doesn't strip unterminated `<think>` blocks

`src/lib/server/executor.ts:205-216`:

```ts
const stripped = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()
if (stripped === "") throw new Error("Step produced no output")
const extracted = extractJsonBlock(stripped)
const repaired = jsonrepair(extracted)
```

The regex requires a closing `</think>`. If the model emits only thinking with no closer (truncation, format error), `stripped` keeps the prose. `extractJsonBlock` finds no `[`/`{` and returns the trimmed input. `jsonrepair` happily wraps the prose in quotes; `JSON.parse` succeeds; the step "succeeds" with garbage JSON.

**Fix:** also strip `/<think>[\s\S]*$/` after the closed-tag pass.

### 9. `fetch_url` has no per-request timeout

`src/lib/server/tools.ts:157-203` only caps total bytes (500 KB). A slow upstream that trickles bytes can hold the call open indefinitely.

**Fix:** wrap the request in `AbortSignal.timeout(15_000)` (or similar) and unify with the existing `controller`.

### 10. `PUT /api/sessions/[id]` accepts any `agent_id` value

`src/routes/api/sessions/[id]/+server.ts:28-30`:

```ts
if (body?.agent_id !== undefined) {
    stmts.updateSessionAgent.run(body.agent_id, now, params.id)
}
```

No type check — numbers and arrays can be stored in the `TEXT` column (`123` becomes `"123.0"`, `["a"]` becomes `"a"`), while objects throw a low-level SQLite binding error and return a 500 instead of a 400.

**Fix:** require `typeof body.agent_id === 'string' || body.agent_id === null` before binding.

### 11. Session 404s are re-logged as errors

`src/routes/api/sessions/[id]/+server.ts:34-37, 47-50` catches `error()` throws and logs them with `console.error` before re-throwing. Compare `src/routes/api/sessions/[id]/messages/+server.ts:45` which has `if (err.status) throw err` to bypass the noisy log path.

**Fix:** add the same guard in the session route handlers.

### 12. `defaultModel` dropdown shows blank when the configured model is not in the LLM's list

`src/lib/components/SettingsModal.svelte:194-201`. If `models` is empty (LLM offline) or the model has been removed upstream, the `<select>`'s `bind:value` keeps the configured value but no option matches, so the field appears empty. The user assumes "I need to pick one", picks something else, and silently overwrites their previous selection on save.

**Fix:** if `defaultModel` isn't in `models`, prepend it as a forced option labelled "(unavailable)" so the user sees the previously-configured value.

### 13. `Chat.svelte` `{#each}` keying causes a mid-stream remount

`src/lib/components/Chat.svelte:524` keys on `msg.id ?? \`placeholder-${i}\``. The assistant placeholder is pushed without an id (line 156); the real id is assigned only after the stream finishes (lines 313, 326). When the id appears, the `{#each}` key changes from `placeholder-N` to the numeric id, causing Svelte to re-mount the message DOM — visible flicker on long messages.

**Fix:** thread `serverAssistantId` (already returned in the `X-Assistant-Message-Id` response header) into the placeholder when creating it, or key on a stable client-generated UUID stored alongside the message.

---

## Quality / consistency

### 14. Shell timeout error message is opaque

When `execAsync` in `src/lib/server/shell.ts` times out, the rejected error message is the generic `Command failed: …` — `signal: SIGTERM` and `killed: true` are present on the error object but never surfaced. The executor emits `err.message` to the UI, which doesn't say "timeout".

**Fix:** detect `err.killed && err.signal === 'SIGTERM'` and re-throw with `Error(\`shell command timed out after \${timeoutSeconds}s\`)`.

### 15. `validateWorkflow` doesn't verify loop `stepId` references

`src/lib/server/validation.ts:99-109` accepts any string for `LoopStepConfig.stepId`. A typo lands silently — `substitute()` warns at runtime, the loop runs zero iterations, and the user has to trace back from "no iterations happened" to "the source step id is misspelled".

**Fix:** post-validation pass that walks the tree and confirms every `loop.config.stepId` matches an earlier step in scope.

### 16. `SettingsModal` has no UI for `postRunHook`

`src/lib/components/SettingsModal.svelte:24` declares `postRunHook` state, snapshots it for dirty-detection, and includes it in the save payload — but no form control reads or writes it. The value in `settings.json` is only there because it was set by hand.

**Fix:** add a workflow-picker dropdown, or remove the dead state + snapshot fields.

### 17. `workflowCache` value type includes unused `null`

`src/lib/server/workflows.ts:38` — `Map<string, Workflow | null>` but null is never set (the comment at line 80 explicitly says "don't cache negatives"). Drop `| null`.

### 18. `run-log.ts` references `started` before its declaration

`src/lib/server/run-log.ts` — `writeMetaIfNeeded` (line 65) reads `started` (line 84) by closure. Calls happen well after both are initialized, so no TDZ in practice, but the ordering reads as fragile.

**Fix:** move `const started = Date.now()` above the function declarations.

### 19. Dead try/catch in `SettingsModal` env parsing

`src/lib/components/SettingsModal.svelte:118-129` wraps `newEnv.trim().split('\n').map(...)` in a try/catch. None of those operations can throw. Either remove the catch or actually validate (e.g. reject lines without `=`).

### 20. `imagegen.py`'s `lru_cache` is dead in script mode

`scripts/imagegen.py:67-104` decorates pipeline loaders with `@lru_cache(maxsize=1)`. Each invocation is a fresh Python process — the cache helps zero. Either drop the decorator or run the script as a long-lived RPC daemon to make caching meaningful.

### 21. `parseItems` silently falls back from JSON to lines

`src/lib/server/executor.ts:28-41` warns to `console.warn` when JSON parsing fails, then returns line-split items. The user, looking at the run log, sees iteration over the wrong unit and has no clear breadcrumb to the parse failure.

**Fix:** include a marker in the warning that surfaces to the UI (e.g. a step-level `node:warn` event) or fail hard so the upstream prompt can be corrected.

### 22. `fetch_url` HTML stripping doesn't decode entities

`src/lib/server/tools.ts:188-195` strips tags and only `&nbsp;`. Entities like `&amp;`, `&lt;`, `&#x27;` flow through verbatim into the LLM context. Quality of fetched-page summarisation suffers as a result.

**Fix:** decode the top ~20 HTML entities, or pull in a small entity-decoder helper.

### 23. `settings.json` at the repo root contains personal values

`/home/aristath/assistant/settings.json` carries a LAN IP (`192.168.1.11`), specific model name (`qwen36-35b-a3b-q8`), and full MCP server config. The overlay layer (`~/.assistant/settings.json`) is meant for user customization, but this file is the "core" defaults loaded from `process.cwd()/settings.json`.

**Fix:** rename to `settings.example.json` and gitignore the live one, or keep only generic defaults (matching `defaults` in `settings.ts`) here.

---

## Mapping to ISSUES.md

| ISSUES.md item | Code path | Notes |
|---|---|---|
| 1. Context overflow on first loop iter | `executor.ts:530` per-iteration `new Map(snapshotOutputs)` carries the entire upstream output forward | Combined with the loop-output-discard issue (#7), upstream context isn't reusable downstream but still bloats every iteration's prompt. Consider stripping huge sources from the snapshot before fan-out. |
| 2. `db_query` not available | No `db_query` builtin; expected from MCP server config that wasn't wired into the run | Confirm an MCP `databases` server in `settings.mcpServers`, or remove `db_query` references from prompts. |
| 3. XML tool-call parse errors | `xml-tool-calls.ts:24` regex matches the documented format | The actual offending payloads in the log may have whitespace or attribute variations the regex doesn't cover — capture failing inputs to `~/.assistant/run-logs/` to confirm coverage and adapt the grammar. |
| 4. `research-macro` loop ran 1 iteration | See bug #7 above | Without per-iteration output access, downstream condition steps can't tell "loop produced N items" from "loop produced 0 items". |
| 5. Empty output from securities | See bug #6 above (parallel loop swallowing) and bug #8 (repairJson masking think-only output as success) | Both paths can produce empty/garbage iteration results without obvious surface errors. |

---

## Recommended quick fixes (high-value, low-effort)

1. **#1**: change the `MAX_TOOL_ITERATIONS` path to call `finishRun(run, "error", ...)`.
2. **#2**: thread the abort signal through `compactConversation`.
3. **#6**: forward parallel-loop worker exceptions as `node:error` events.
4. **#11**: add `if (err.status) throw err` to the session route catches.
5. **#16**: add a workflow-picker for `postRunHook` in `SettingsModal`, or remove the unused state.
6. **#4**: handle or remove `registry:truncated`.
7. **#21**: turn the JSON-fallback warning into a visible step note when it fires.

#1, #2, #6, and #11 are most likely to bite again given the run-logging issues already documented in `ISSUES.md`.
