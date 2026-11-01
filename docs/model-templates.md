# Model chat templates

Open **Settings → Model templates** to edit a model's Jinja chat template. This is
the formatter that turns roles, reasoning, tools and attachments into model input.
It is separate from [CONTEXT.md](context.md), which supplies Clara's instructions.
SOUL and the model's own files are never edited by this feature.

Select a concrete model, click **Copy model template**, edit the copy, and use
**Validate and preview** to inspect its rendered prompt. The preview request is
editable JSON: use it to exercise system messages, previous reasoning, tools or
other branches. Preview runs the actual backend tokenizer and detokenizer, without
generating a response. It may load the selected model. Validation checks the supplied
example; it cannot prove that every possible template branch is correct.

Check **Use this template for this model**, then **Save template**. Saves validate
against a basic chat before publishing and reject stale revisions instead of
overwriting concurrent edits. Invalid templates do not replace the saved copy.
To restore normal formatting, uncheck the option and save; the edited copy remains
available. Templates have their own Save button, separate from the general settings.

Copies live in `~/.clara/model-templates/<encoded-model-id>.jinja`. Disabled copies
have a `.disabled` suffix. Direct edits apply on the next request too. The settings
panel displays the exact path, so Clara can also inspect or edit a copy with her
ordinary file capabilities. Back up this folder with the rest of Clara's data.

Per-request overrides currently use vLLM's `chat_template` API and require its
`--trust-request-chat-template` startup flag. Models using a backend without this
interface are disabled in the selector. One model's template never applies to
another. Clara sends enabled copies as `chat_template_overrides`, keyed by concrete
model ID; inference-router selects and removes this map after resolving aliases
and CPU fallbacks. Only the resolved model's template is forwarded. With no matching
override, the backend uses its normal template. Other inference-router clients are
unaffected unless they supply their own override.

The initial copy retains the original model formatting. Editing a template can
allow additional message roles or positions, but does not establish how well the
model understands them. Preserve the model's token delimiters, multimodal handling,
reasoning and tool formatting unless intentionally testing a change.

If an ordinary chat turn ends with only reasoning or an empty response, Clara
keeps the reasoning separate and retries once with thinking disabled to obtain a
visible answer. A second missing answer is reported as an error, rather than a
completed reply. Private thoughts, background work and completed inline actions
can still finish silently; tool calls continue through the normal tool loop.

The deployed Qwen template copies put Clara's context, beginning with SOUL and her
inline actions, before a concise native-tool appendix. The appendix describes only
the available native schemas and their call syntax. The preference for matching
inline actions lives in `CONTEXT.md`, alongside their generated definitions; keep
that behavioural guidance there rather than duplicating it in model templates.
Native discovery and calls remain available for operations the elements do not
cover. Changing this presentation does not change the model's training or guarantee
which mechanism it will choose.

The authenticated `/api/settings/model-templates` endpoint lists models and reads
copies with GET (`?model=ID`). POST saves `{model, template, enabled, revision}` or
previews `{action:"preview", model, template, request:{messages:[...]}}`. Preview
returns the rendered `prompt` and token `count`.

Clara preserves later system messages in place. If a backend explicitly rejects
their role or position before sending any output, the shared chat transport retries
once with only later system messages converted to labelled runtime user messages.
The initial system message, message order, native tool pairs, and canonical chat
files are preserved. Unrelated errors still surface. This detection is per request,
because an alias may route to a different model on the next request. It cannot
detect templates that silently discard messages; inspect rendered prompts too.
See [Runtime messages](runtime-messages.md).

The deployed CPU subconscious model uses llama.cpp, which reads its template at process startup
rather than accepting vLLM's request-template override. Its editable copy lives in
`~/.clara/backend-templates/qwen3.6-35b-a3b-mtp-q2kxl-cpu-256k.jinja`; its
inference-router model has `--chat-template-file` pointing to that copy. Changes
require an idle backend reload. The GGUF's embedded template is unchanged. This
backend remains disabled in the per-request template editor. Its copy preserves
later system messages that the embedded template silently discards.
