# Inline actions

Inline actions let Clara request actions while writing a response. One shared
interpreter maps editable JSON recipes to existing tools or playbooks. Adding a
name never requires changing a parser switch, UI component, or prompt template.

In a normal conversation, `<follow-up/>` schedules another thought after a
30-second pause; `<follow-up seconds="10"/>` chooses a different pause. The delay
begins after the full turn and its jobs finish, a user reply cancels it, and the
latest choice replaces the pending one. The receipt confirms scheduling, not
delivery. See [chat.md](chat.md#self-scheduled-follow-ups) for lifecycle rules.

The [Go engine](../packages/shortcodes) owns recipe records and interpretation.
Core supplies live permissions, dispatches existing tools/playbooks and renders
instructions and receipts. Native-worker recovery retains pending input and
recipe writes; accepted parser callbacks are not delivered twice. No additional
recipe format or action store is introduced.

## Your recipe files

Definitions belong to Clara, outside the Core checkout: `@/shortcodes/`, which
expands to `~/.clara/shortcodes/`. Each `NAME.json` defines `<NAME>`. Direct file
edits and new files are read on the next model generation without a rebuild or
restart. Invalid files appear as diagnostics in Clara's instructions; other
recipes continue working. Removing a file removes the shortcode next generation.

Discover the ordinary `shortcode_recipes` tool with `tools_list({"group":"shortcodes"})` to list, read,
validate, save, enable, disable, delete, inspect history, and restore definitions.
It is subject to normal tool permissions. The tool returns
the complete definition and its revision. Read before editing and pass that
`expected_revision` to avoid overwriting a concurrent change. Use `"missing"` to
create only. Omitting the check allows an intentional unconditional write.

Saving/deleting through the tool preserves prior files in
`@/shortcodes/.history/NAME/REVISION.json`. Use `history`, then `restore` with the
chosen `revision`. Direct file edits are authoritative but do not automatically
create history. Recipe files written by the tool are private, atomically replaced
and flushed to disk. They are not stored in browser storage or Core resources.
Back up this directory with Clara's other data.

## If an element is called as a native tool

Each enabled, valid element automatically gets a hidden correction handler with
exactly the same name. No tool schema or discovery listing advertises it. This is
a correction only: calling `image(...)` returns a concise error directing me to
write `<image>` in response text. A tag or attribute-bearing fragment used as the
native tool name is recognised too: `display mode="media" asset_id="ID"/` returns
`Write: <display mode="media" asset_id="ID"/>`, preserving the supplied selection.
The suggestion is built from the current recipe and escaped as literal markup;
it is guidance, not an action. Nothing is executed, no job is submitted, and the
reply is not a completion receipt. Mistaken or malformed arguments still receive
the correction. I should write the suggested element in my response, rather than
conclude that the element is missing or switch to its backing tool.

These functions follow the same validated recipe snapshot as the inline parser.
Adding, editing, disabling or removing a definition updates them on the next
generation. Disabled, invalid or unavailable definitions get no correction tool.
`tools_list` is reserved so a recipe cannot replace native discovery.

If an element and a real tool share a name, such as `edit_image`, a model-authored
native call gets the correction. An actual inline element still invokes its real
backend through the ordinary permission checks and dispatcher. Hidden correction handlers
never replace that internal registry. Tool/playbook prompts have no correction
functions because they cannot execute response elements.

`<rest>` is available only in an unarchived autonomy session owned by the current
profile. Normal chats, thought-specific sessions and delegated workers receive
neither its inline instructions nor a native correction handler. Its backend still
requires the current active scheduled cycle before saving a rest choice.

## Recipe format

For example, `@/shortcodes/note.json`:

```json
{
  "description": "Set my current status while I write.",
  "enabled": true,
  "has_content": true,
  "show_content": false,
  "props": {
    "prefix": {
      "type": "string",
      "default": "",
      "description": "Optional framing for another argument."
    }
  },
  "tool_call": "set_status",
  "tool_call_args": {
    "text": "$content"
  },
  "examples": ["<note>Thinking about the garden</note>"]
}
```

The filename is the element name. An optional `name` field must match it. Names
and property names use lowercase letters, digits, underscores and hyphens,
starting with a letter. Element names are limited to 64 characters for their
native correction functions. Reasoning/protocol/code names and `tools_list` are reserved.

Optional `usage` supplies the complete model-facing how-to guide. Keep it brief, include copyable examples and valid choices; when present it replaces the generated property/schema listing. Configuration and argument handling are unchanged.

`description` and `has_content` are required. With `has_content: true`, the body is
required by default. Set `content_required: false` to allow both a body and a
self-closing form, as used by `<display mode="media" asset_id="ID"/>` and
`<attention/>`. `$content` is an empty string when no body is supplied. Omit this
setting for actions that need meaningful content, such as image generation,
speech or remembering; empty bodies remain errors for those recipes.
`content_required: true` requires `has_content: true`. `enabled` and `show_content` default
to true. Optional `hide_content_prop` names a declared boolean property; its resolved
true value hides the body for that invocation. `show_content: false` always hides
the body. Existing recipes without this field keep their display behavior.
`continue_on_result` defaults to false. `props` and `tool_call_args` default to empty objects; `examples` defaults
to an empty array. Every declared property requires a valid `default`.

Property types are `string`, `number`, `integer`, `boolean`, `object`, and `array`.
`valid_options`, when supplied, is a nonempty array of values of the declared
type; the default must be one of them. Property `description` is optional.

Set `omit_if_default: true` on a property to omit object arguments mapped from
that property whenever its value equals its default. In particular,
`{"type":"number","default":null,"omit_if_default":true}` means “inherit the
target's default unless a number is supplied.” This nullable default works with
every property type; an explicit `null` attribute also requests inheritance.
The null inheritance default need not be listed in `valid_options`.
Explicit `0`, `false`, empty strings and empty arrays remain overrides when the
default is null. Literal null arguments and array positions are preserved. This
keeps model, style and sampling defaults in their owning playbooks rather than
duplicating them in shortcode recipes. Without `omit_if_default`, existing
default forwarding is unchanged.

Argument values may be literal JSON, exactly `"$content"`, or exactly
`"$props.PROPERTY"`. References retain their types inside nested objects and
arrays. `"$$content"` means the literal string `"$content"`. There is no string
interpolation, expression evaluation, shell execution, or implicit argument
invention. Read the target tool's schema before mapping arguments.

Supply exactly one `tool_call` or `playbook`. A playbook binding uses the existing
`run_playbook` tool, with `tool_call_args` mapped to its `inputs`. Existing playbook
execution owns steps, permissions, recovery, and output assets. Shortcodes do not
introduce another workflow language. For example:

```json
{
  "description": "Run my existing capture playbook on this text.",
  "has_content": true,
  "props": {},
  "playbook": "my-capture-playbook",
  "tool_call_args": { "source": "$content" }
}
```

This example requires a real playbook with that name and input. `validate` checks
without saving. `save` checks recipe structure, target availability, and simple
required-argument/type constraints. Complex target constraints remain owned by
the existing target validators. Disabling a recipe does not require its target
to remain available.

## Instructions and interpretation

Every generation snapshots the definitions available through its permitted tool
catalog. The generated shortcode instructions appear immediately after SOUL at
the beginning of the system prompt, before USER and other runtime instructions.
A recipe with `usage` contributes that how-to guide verbatim. Other recipes use
the generated syntax, argument choices, defaults and examples.
Definitions changed during a generation cannot change an invocation's meaning.

A content-bearing element looks like `<note>the text</note>`. Content-free
recipes use `<NAME/>`. Properties are optional because all have defaults.
Attribute values accept single/double quotes or simple unquoted values. Standard
XML entities are decoded. The parser is incremental and independent of network
chunk boundaries.

Only newly generated response content executes inline actions. Reserved runtime blocks (`clara_runtime`, `clara_recollection` and other `clara_` names) are inert, including unfinished echoes at normal generation end. Legacy bracketed harness markers are also inert. Quoted or code examples remain literal. Reasoning, quoted
examples, Markdown blockquotes, inline/fenced code, escaped markup, user input,
tool output, loaded history, and message edits are inert. Use ordinary tool calls
inside reasoning. Shortcodes do not nest; content is treated as an opaque body.
Use code or `&lt;` when discussing element syntax literally.

Recovery is deterministic:

- Omitted properties take defaults. Invalid typed/allowed values also take
  defaults, with a recovery note.
- Property names match case-insensitively. A unique name within one insertion,
  deletion, substitution, or adjacent transposition is corrected (`styel` to
  `style`). Unknown or ambiguous names are ignored with a note; defaults remain.
- Numbers, booleans, JSON object/array attributes, and case-insensitive allowed
  string values are normalized when unambiguous.
- At normal generation end, a missing closing element or its final delimiter is
  recovered from the actual generated body. A content-free opening missing its
  final delimiter can execute using parsed properties and defaults.
- Missing free-form content is never invented. A recognizable request without
  its required body produces a failure receipt instead of executing.
- Cancellation, transport failure, and automatic loop retries do not complete
  unfinished elements. Recognized unfinished elements use their display rules,
  so hidden bodies do not leak into the reply; they are not executed. Complete requests
  already admitted to execution retain their normal job lifecycle.

## Execution, receipts, and display

An invocation records its original markup, recipe revision, mapped arguments,
and recovery notes alongside the canonical tool call. Stable IDs use the run,
message, generation, and source offset. The ordinary tool dispatcher enforces
permissions and owns admission, resource coordination, job identity, completion,
assets, and recovery. Recipes grant no additional tool access.

Complete elements may execute during streaming. Only normal generation end
permits recovery of incomplete syntax. On an automatic model loop retry,
failed prose is discarded while accepted actions and their receipts are retained.
Matching actions in the retry reuse their original execution; new actions can
execute normally with a distinct attempt identity. Repeated identical actions
within one successful attempt retain their separate occurrences.

The UI labels receipts `<image> ✓`, `<image> pending`, or `<image> failed`. Model-facing receipts are separate system-role runtime observations in `<clara_runtime>` JSON blocks, with kind `inline_action_result`, the action name, call ID, status and optional job ID. They are runtime data, never new user requests. JSON escapes markup so payloads cannot masquerade as executable elements.
Clara authored the inline action; the harness ran its backend. Backend arguments and
results remain in collapsed diagnostics rather than appearing as an additional
ordinary tool call. The same attribution is preserved in loaded and compacted
history. Runtime receipts enter model context after the current generation ends.

Receipts and attachments use the normal structured chat protocol. Acceptance
means pending; it is not success. Completion/failure/unknown outcomes return
through existing job delivery. Do not resubmit pending or uncertain mutations.
Existing job recovery marks non-resumable interrupted actions unknown rather
than blindly repeating side effects; downstream systems still determine whether
an external side effect can be deduplicated. There is no blanket retry count.

Chat places inline-action receipts, ordinary tool receipts, and prose inside one
`.markdown-content` wrapper. The whole message is parsed as one Markdown document,
so paragraphs, emphasis, links and lists continue across action boundaries. Inline
controls are children of the actual paragraph or list item, with no fragment wrappers
or CSS rules that join separate paragraphs. Receipts inherit the response's font
and line height; their details open in a popover outside the prose. Images, video,
reasoning and audio attachments retain their appropriate block layout. SFX keeps
its text-sized play/stop character.

Original markup stays in the tool call's `shortcode` metadata. Response text
contains the chosen visible content, with markup removed. Web and Android render
ordinary text, tool disclosures, and asset parts; neither client interprets or
executes shortcodes. Historical projection places action intent and receipts in separate runtime observations. Hidden expressions remain available as escaped JSON data; visible action bodies appear once as assistant text. It never reconstructs executable markup as assistant speech. The technical `shortcode_recipes` tool, `shortcodes/` directory and stored `shortcode` metadata retain their names for compatibility; Clara-facing prose calls these inline actions. Memory saves and requested work automatically continue with their actual results.
Successful presence, sound, speech, status and inner-thought actions stay quiet;
failures and unknown outcomes return for consideration. Results produced by one
response are processed together where possible. The continuation may finish
silently. Existing recipes can opt quiet actions into continuation with
`continue_on_result: true`; Clara supplies no extra callback argument.
Cancelled work is not resumed. Delivery is idempotent, and each receipt retains
its invocation and pending job ID. Never emit the action again merely to check it.

## Images

The supplied [image recipe](../data/shortcodes/image.json) calls
`generate-clara-image`, which gets editable text appearances from `visual-identity`.
`<image>Clara reading by a window</image>` inherits the image playbook's subjects,
model, style and sampling defaults. `entities='[]'` requests a general image
without text identity. Other subject names must exist in the visual identity
recipe; they no longer select photographs. The old `count` property is retired.

The supplied [editing recipe](../data/shortcodes/edit_image.json) calls
`edit_image`. For example,
`<edit_image reference_image="OWNED_ASSET_ID">Change the blouse to blue.</edit_image>`.
Supply an owned asset ID or absolute local image path. This shortcut uses the
reference for identity and does not insert Clara's text appearance. Omitting the
reference fails before generation. Krea loads ReID automatically; a style such
as `style="retroanime"` stacks its LoRA and appends its trigger. Both recipes
expose model/style overrides, adapter strengths and sampling controls. An
omitted control inherits its target's defaults, without copying those defaults
into the shortcode. See [Images](./images.md) for supported models and styles.

Install these definitions into `@/shortcodes/` through `shortcode_recipes` with
the current `expected_revision` (or `"missing"` for a new definition). Installation
is explicit: the bundled examples never overwrite Clara's live customizations
automatically. Prior definitions remain in recipe history. After installation,
edits take effect on the next generation without restarting Core.

## Extending the vocabulary

Choose an existing tool or playbook, read its schema, create a recipe with valid
property defaults and explicit argument mappings, validate, then save. The next
generation receives the new instructions automatically. Memory drafting,
deduplication, media generation, and other capability-specific work belong in
their tools/playbooks; this framework only interprets Clara's chosen expression
and dispatches it reliably.

## Remember while responding

The supplied [remember recipe](../data/shortcodes/remember.json) records memories
through `memory_record`, using the same store, indexes, scope and permissions.
Use it for routine new memories while composing a response:

```xml
I remember <remember>John borrowed a library book and plans to return it.</remember>
```

The passage stays visible in that position; only the tags disappear. To save a
passage without saying it in the visible reply:

```xml
I hear you. <remember hidden="true">Mary recommended an astronomy book to John during a library workshop.</remember> That sounds lovely.
```

`hidden` defaults to false. No title, taxonomies or other fields are required.
The saved body is the authored passage, with the framework's existing XML entity
decoding; there is no model rewrite, summary, classification or automatic splitting.
Surrounding response text and whitespace are preserved. Hidden bodies stay in
inspectable invocation diagnostics, outside ordinary reply text.

Write small, compact memories, each containing one idea. Each memory should make
sense if you read it two years later with no surrounding conversation. If you’re
remembering several things, save them as separate memories. For example:

```xml
<remember>John prefers illustrated library books.</remember>
<remember>Mary recommended an astronomy book to John during a library workshop.</remember>
<remember>John added the astronomy book to his reading list.</remember>
```

The UI shows `<remember> ✓` after saving. Clara receives a runtime receipt named `remember` with status `completed`; pending is unfinished and failed is not confirmed saved.
Receipts use the existing lifecycle and do not force another model generation.
Inspect the original receipt/job before repeating an uncertain action. Retrying
the same invocation uses its operation identity; independent saves of the same
text remain independent records. Memories participate in normal semantic recall;
embeddings are populated through the existing search/index mechanism.

The runtime attaches the originating assistant message and invocation references.
These identify Clara's expression, including hidden passages in its shortcode
metadata; they are not verbatim user testimony. Existing explicit user-evidence
and supporting-context arguments remain available through memory tools. Source
references are useful for investigation, but the memory must stand on its own.

Install the shipped definition only when no `@/shortcodes/remember.json` exists,
using `shortcode_recipes` with `expected_revision="missing"`, or, on the host:

```bash
mkdir -p ~/.clara/shortcodes
cp -n data/shortcodes/remember.json ~/.clara/shortcodes/remember.json
```

Read `shortcode_recipes({"action":"read","name":"remember"})` before editing.
Its `usage` is the complete editable how-to included with the available shortcodes
in the initial context, after SOUL. Save with the returned `expected_revision`;
changes apply on the next generation. Preserve existing custom or disabled recipes.
No SOUL changes are required or performed by installation.
