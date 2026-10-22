# Subconscious thinking and model work

Clara's private thinking uses the globally selected `innerVoiceModel`, defaulting
to the inference-router alias `subconcious`. Physical model selection and CPU/GPU
placement belong to the router; the alias spelling is intentional.

## Asking my inner voice

From a normal conversation, use `<inner-thought>a self-contained thought</inner-thought>`.
The discoverable `call_subconcious({"prompt":"a self-contained thought"})` tool
starts the same kind of private thinking session. It is no longer a bare text
completion utility and accepts only `prompt`.

Each accepted invocation creates one private conversation under Clara's account.
Its receipt means **started**, not finished. It begins when the subconscious model
becomes available, with SOUL, permitted inline elements and tool discovery,
current context, memory recall, and its own context-managed history and notes.
It can investigate and use its permitted tools over multiple generations.
`<bring-forward>` returns only her chosen contribution to the exact originating
chat on its next generation; `<terminate-session/>` ends without a contribution.
The private transcript stays private. Neither entry point copies the full source
conversation, sends a user-visible reply, or wakes the foreground automatically.
See [inner voice](inner-voice.md) for lifecycle, permissions and recovery.

The native entry point requires an actual foreground invocation, including its
runtime-owned originating message/call references. It cannot be used as a raw
text step in a playbook or recursively from another private session. Old
`system_prompt`, `max_tokens`, `temperature` and `thinking` arguments are removed;
her normal runtime and the configured model control the session.

## Mechanical model work

Compaction still uses the internal text-only `callSubconcious` transport with its
configured compression prompt and model. It receives no SOUL, chat history or
private-thinking instructions and cannot execute inline elements or tools.

The shipped identity-image pipeline uses `select_identity_references` for its
text-only reference selection. It accepts the scene/candidate selection prompt,
uses deterministic generation settings, and returns selection text for the
pipeline to validate. It does not start a private session or change files. This
keeps mechanical media work separate from Clara's own thinking.

## Connection and scheduling

`SUBCONCIOUS_BASE_URL` optionally selects the OpenAI-compatible base including
`/v1`; otherwise Clara uses `llmBaseUrl`. `SUBCONCIOUS_API_KEY` optionally supplies
a separate key, otherwise `llmApiKey` is used. Model discovery uses this connection
too. The production unit points it at the local inference-router.

Core serializes its background inference requests. Foreground compaction takes
priority over queued inner work at request boundaries; active inference is not
cancelled for scheduling. The router owns admission for other applications and
backend loading. Media handoff follows its normal configuration.

## Verification

Unit tests cover source-bound creation, delivery, permission inheritance and
separate mechanical transport controls. The opt-in synthetic private thought test
is `src/lib/server/inner-voice/live.test.ts`; set `CLARA_INNER_LIVE_URL` only after
coordinating real-model testing. `scripts/tests/live_clara_subconcious.mjs` runs
that isolated qualification. No real-model test runs in ordinary checks.

## Upgrading existing installations

Before starting this revision, stop Core and playbook writers. Existing local
`identity-seeds/playbook.js` overrides may still use the former bare model tool.
With Node 24, dry-run and apply their targeted conversion:

```sh
node scripts/migrate-identity-reference-tool.mjs --root /var/home/aristath/.clara
node scripts/migrate-identity-reference-tool.mjs --root /var/home/aristath/.clara --apply
```

The conversion replaces only the known mechanical reference-selection call,
preserves all other script text, and backs up the original privately under
`shared/private-thinking-migration-backups/`. An unfamiliar customized call stops
conversion for review; it is never guessed or overwritten. Subsequent runs report
`not-needed`. Unmodified shipped playbooks use the new helper immediately.
No SOUL, HEARTBEAT, chat, memory or private transcript is changed.
