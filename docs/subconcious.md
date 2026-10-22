# Subconscious model

`subconcious` is Clara's stable inference-router alias for her background model.
The identifier uses the configured route spelling. Model IDs, quantization,
context size, backend and hardware belong to the router's model configuration;
Clara does not hardcode them.

The alias serves three related but distinct uses:

- Private inner thought sessions and self-directed time, with their own durable
  conversations and permission profiles. See [Inner voice](inner-voice.md).
- Per-message compaction, whose model and prompt remain separately editable in
  Settings → Models. See [Chat compaction](chat-compaction.md).
- `call_subconcious`, a general text-model tool that receives only the supplied
  input. It does not inherit the current conversation or private inner stream.

## Choosing the model

Register and qualify the desired model in inference-router, then point the alias
at its registered ID. Changing that target does not require rebuilding Clara:

```sh
curl --fail -X PUT http://127.0.0.1:8080/api/aliases/subconcious \
  -H 'Content-Type: application/json' \
  -d '{"alias":"subconcious","target":"your-registered-model-id"}'
```

The route appears in `/v1/models`, Clara's model selectors and the router's alias
editor. Inspect `/api/aliases` and `/api/models` for its current target and
configuration. Loading a different backend is an operational action: preserve
active requests and coordinate with any concurrent model benchmarks.

Settings → Automation → **Inner voice model** defaults to `subconcious`.
Settings → Models → **Subconscious model** selects compaction's route and also
defaults to `subconcious`. Either selection can be changed explicitly; doing so
does not retarget the router alias.

## Text-model tool

Discover `call_subconcious` for an isolated text task. Arguments are:

- `prompt`: required text, including any desired output format.
- `system_prompt`: optional system instruction passed verbatim; none is invented
  when omitted.
- `max_tokens`: optional positive output-token limit.
- `temperature`: optional finite, nonnegative sampling temperature.
- `thinking`: optional model-specific thinking control, forwarded as
  `chat_template_kwargs.enable_thinking`.

The response preserves the model's text unchanged, whether prose, JSON, CSV or
another format. `data` includes the resolved model, output, finish reason,
elapsed milliseconds, optional usage and optional separated reasoning. Partial
output remains partial; a successful HTTP response does not imply the finish
reason was `stop`. Cancellation propagates to the router. No arbitrary output
schema, inference deadline or output-byte cap is imposed by this tool. Normal
retained-tool-result projection can show a bounded excerpt with a result reference.

For example, inside a trusted playbook:

```js
const result = await toolResult("call_subconcious", {
  prompt: "Compare these two short descriptions and identify their common idea.",
  max_tokens: 512,
  thinking: false,
})
if (!result.ok) throw new Error(result.text)
const text = result.data.output
```

## Connection and scheduling

`SUBCONCIOUS_BASE_URL` optionally selects the OpenAI-compatible base including
`/v1`; otherwise Clara uses `llmBaseUrl`. `SUBCONCIOUS_API_KEY` optionally supplies
a separate key, otherwise `llmApiKey` is used. Both the tool and model discovery
use this connection. The production unit points it at the local inference-router.

Core serializes its background inference requests. Foreground compaction and
other foreground calls take priority over queued inner work at request boundaries;
active inference is not cancelled for scheduling. The router still owns admission
for other applications and backend loading. A model's GPU/CPU placement is not
inferred from this alias. Media handoff follows the normal router configuration.

New memories are composed by Clara and saved deterministically through memory
tools or inline actions; recording a memory does not invoke this model to rewrite
it. General text calls likewise do not rewrite SOUL, private conversations or saved
memories.

## Verification

Unit tests cover the alias, caller controls, cancellation, partial responses,
connection settings and permission inheritance. The opt-in synthetic private
thought test is `src/lib/server/inner-voice/live.test.ts`; set
`CLARA_INNER_LIVE_URL` only when coordinated real-model testing is appropriate.
`scripts/tests/live_clara_subconcious.mjs` exercises the native tool through Core.
No real-model test runs as part of ordinary repository checks.
