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

The authenticated `/api/settings/model-templates` endpoint lists models and reads
copies with GET (`?model=ID`). POST saves `{model, template, enabled, revision}` or
previews `{action:"preview", model, template, request:{messages:[...]}}`. Preview
returns the rendered `prompt` and token `count`.
