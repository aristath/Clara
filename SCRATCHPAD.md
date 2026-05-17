# Chat Loop Guard Direction

## Context

Recent commit under investigation:

- `7854486 Add loop guard for LLM output`

The loop guard is important and should remain part of the app's reliability strategy. The issue is the current integration, especially the attempt to rewind/reset already-streamed output.

## Reported Symptoms

- Thinking tokens no longer appear in chat.
- The app seems unstable or crash-like when switching from the browser to another app.

## Root Issue

The commit introduced loop healing as if it could be hidden inside a normal streaming response.

That is the wrong abstraction.

Once text has been streamed to the UI, written to logs, or persisted to SQLite, trying to pretend it never happened creates fragile reset/rewind machinery:

- chat uses a `__RESET__:` text sentinel
- tasks use `node:reset`
- server state has `resetRun(...)`
- streaming persistence was weakened to avoid saving discarded loop output

This is too complicated for the value it provides.

## Agreed Product/Architecture Decision

We prefer a simple, append-only transcript over a complex rewind system.

It is acceptable if the DB contains some loop garbage. That is better than an internally fragile app.

The loop guard should stop runaway output, but it should not try to edit history.

## Desired Behavior

When a loop is detected:

1. Abort/kill the current model request.
2. Finalize the currently open stream formatting.
3. Append a visible marker explaining that a loop was detected and the response is being retried.
4. Retry with a corrective prompt.
5. Continue streaming append-only output.

No rewind.

No `__RESET__:` chat protocol.

No durable-state rollback.

No special DB cleanup for bad partial output.

## Thinking Blocks

If the loop happens while the chat renderer is inside a `<think>` block, the chat layer must close it before appending the retry marker or recovered output.

Example:

```text
<think>
bad repeated reasoning...
</think>

[loop detected; retrying response]

recovered answer...
```

The loop guard itself should not know about `<think>`. It should only report loop detection. The chat layer owns `ThinkTagWrapper` and should call `finalize()` before continuing.

## Reasoning Delta Bug

The new loop guard recognizes both provider reasoning fields:

- `reasoning_content`
- `thinking`

But `src/lib/server/chat/assistant-turn.ts` only reads `reasoning_content`.

That can make thinking tokens disappear from chat for providers/models that emit `thinking`.

Fix direction:

- centralize provider reasoning delta extraction
- use the same helper in both the loop guard and chat rendering path
- keep provider delta normalization separate from literal `<think>` tag parsing

## Persistence Direction

Restore the app's existing durable streaming behavior.

The architecture says chat writes assistant text into SQLite while streaming. That should remain true.

The system should use throttled persistence during streaming, accepting that partial loop output may be persisted.

The DB is not required to be pristine. It is required to be useful for reconnect, cancellation, and crash recovery.

## What To Remove Or Avoid

Avoid building more around reset/rewind semantics.

Likely simplifications:

- remove chat `__RESET__:` protocol if append-only healing replaces it
- avoid making `resetRun(...)` central to loop recovery
- avoid task `node:reset` unless tasks still have a separate clear need for it
- avoid speculative unrelated fixes, such as notification try/catch, unless directly proven relevant

## Open Design Questions

- Should `streamLoopProtectedChatCompletion(...)` keep a healing mode that yields raw OpenAI chunks, or should healing emit structured events such as `loop-detected`?
- What marker text should chat append when a retry happens?
- Should tasks append a retry marker instead of clearing live output?
- What is the simplest way to restore throttled streaming persistence without introducing a new writer abstraction?
- What focused tests prove the append-only behavior across loop detection, thinking-block finalization, retry, and reconnect?

