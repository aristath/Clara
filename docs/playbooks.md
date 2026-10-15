# Playbooks

Playbooks are Clara's reusable pipelines: a saved sequence of scripts, direct tool
calls, and prompts that produces a result without asking the conversation model
to plan the same sequence repeatedly. Intermediate results stay inside the
playbook. The calling conversation starts a run and reads its final result.

The runtime supports two definition formats: a folder with an async JavaScript
orchestrator, and a Markdown file with declarative steps. Both use the same
device-wide durable queue, execution engine, permissions, run history, and
checkpoint recovery. Playbooks run when requested; there is no playbook cron or
freshness scheduler.

This guide covers Clara's implementation. Its research examples follow the
existing Sentinel pipelines in `~/sentinel/sentinel/task_definitions/`, especially
`analyze-security`, `rate-security`, `rate-portfolio`, and
`refresh-securities-universe`. Sentinel's own scheduling, financial tools,
service environment variables, and extra prompt options belong to Sentinel and
are not automatically available in Clara.

## Start, inspect, and stop a run

Clara exposes three model-facing tools:

- `list_playbooks()` lists configured IDs, names, and descriptions.
- `run_playbook({ playbook_id, inputs, reasoning_effort })` starts a durable run, waits for completion,
  and returns its final output, artifacts, status and `runId`. Use
  `_execution.mode: "async"` to accept a background tool job instead. `playbook_id` accepts an ID or an exact display
  name, case-insensitively. `reasoning_effort` selects a configured reasoning
  level for LLM prompts (such as `low`, `medium`, or `xhigh`); omitted values use
  the configured default.
- `read_playbook_run({ run_id, wait_seconds })` reads status and the last completed
  step output. `wait_seconds` defaults to zero, is rounded down, and is bounded
  to 300 seconds. It may return before the run finishes; inspect `status` and
  `final`. Pending reads are successful observations (`ok: true`, `final: false`).
  A terminal execution failure has `ok: false`; successful completion has
  `status: "succeeded"` and `ok: true`. Blocking execution needs no status call.

For example, the conversation can submit one request and then wait for its result:

```json
{
  "playbook_id": "identity-seeds",
  "inputs": { "prompt": "Clara writing in a notebook, seated, with a side braid" },
  "reasoning_effort": "medium"
}
```

Input values accept ordinary JSON, including objects, nested arrays and null.
Typed values remain intact in API and durable queue/run records. When execution
prepares the string environment, literal strings are preserved and all other
values are JSON-encoded once. Existing encoded string inputs remain compatible.
Public callers pass structured references directly, such as
`"sources": [{"session_id":"conversation-id","message_id":123}]`.
In folder orchestrators, inputs are available as `process.env.<input-name>`.
Markdown playbooks receive serialized strings in the initial output map.

Blocking tool calls use the accepted tool job ID as the durable playbook run ID.
Recovery reattaches to that identity instead of enqueuing another operation.
Waiting playbooks coordinate without consuming ordinary tool worker slots.
Inside a folder playbook, use the existing `runPlaybook()` helper for nested runs;
queue-and-wait through the raw `run_playbook` tool is rejected to avoid deadlock.
Explicit cancellation stops the owned run; process shutdown retains accepted
work and checkpoints for restart recovery. The 300-second limit applies only to
individual status reads, not blocking execution.

The Playbooks screen at `/app/playbooks` lists, edits, validates, runs, and stops
playbooks. The Runs screen shows durable history and step events. A second
manual run of the same playbook is rejected while it already has queued or
running work. Use Stop in the Playbooks screen, or
`DELETE /api/playbooks/<id>/run`, to cancel explicit work.

A configured default model is required by the queue worker, including for
playbooks containing only scripts or direct tools. Model-backed steps use the
configured runtime and selected reasoning level.

## Reasoning levels

Reasoning levels use the same configurable labels as chat. The chosen level is
sent as the LLM completion request's `reasoning_effort` parameter on every model
turn, and is saved with the queued work and run history. Nested playbooks inherit
it. `prompt(file, { reasoningEffort: "low" })` can override it for one prompt.
An empty `reasoningLevels` setting omits `reasoning_effort` from model requests
and hides the playbook UI selector. Reasoning level does not change deterministic
scripts, media filtering, image styles, or image-generation settings.

## Ownership and permissions

Definitions, overrides, artifacts, and the queue belong to the device-wide
Clara data root. Runs default to the global `clara` identity. A definition with
`runAs: "caller"` uses the requesting user's media library, workspace, settings,
and tool permissions for manual runs. The bundled identity-seeds playbook opts
into this caller context. The requesting user and execution user are both
recorded in durable history, and recovery keeps the saved execution user.

Use the Playbooks permission profile to control allowed built-in and MCP tools.
It applies to direct `tool()` calls, declarative tool steps, and model tool use
inside prompt, MAGI, condition, and until steps. Permissions are checked against
the resolved canonical tool name. A conversation's advanced-tools switch does
not disable the Playbooks profile.

Canonical MCP tool names are accepted. A historical raw MCP child name is also
accepted when it identifies exactly one connected tool; ambiguous names fail.
An external Sentinel tool still uses Sentinel's actual tool name. Renaming
Clara's feature does not rename another service's API.

Folder JavaScript runs in the real Node environment, with `require`, `fetch`,
`Buffer`, and other normal Node facilities. Scripts and shell commands use the
Clara service owner's OS authority. The tool permission profile controls tool
calls; it is not an OS sandbox for arbitrary JavaScript or child processes.

## Definition storage and overlays

Bundled definitions live in the repository:

```text
data/playbooks/<id>/
data/playbooks/<id>.md
```

User definitions and overrides live under:

```text
~/.clara/playbooks/<id>/
~/.clara/playbooks/<id>.md
```

A user definition with the same ID shadows the bundled definition. On the first
edit of a bundled folder, Clara copies the complete folder into the user tree
before editing, so prompts and scripts remain together. Editing bundled
Markdown creates a user override. The UI leaves repository definitions intact.
Deleting a user override makes the bundled definition visible again. A bundled
core definition cannot itself be deleted through the app.

IDs use lowercase letters, numbers, dots, underscores, and dashes. File APIs
accept sibling filenames, not paths; traversal, separators, and symlink escapes
are rejected. Editable sibling extensions are `.js`, `.mjs`, `.py`, `.sh`, `.md`,
`.json`, and `.txt`. `playbook.js` and `playbook.json` are protected entry files;
other siblings can be created, saved, and deleted.

The UI's New action creates a Markdown definition. To create a folder
orchestrator, place its folder in the user definition directory, then refresh
the Playbooks screen. Its files and metadata are editable there.

## Folder format

A folder requires `playbook.js`. Metadata is optional:

```text
identity-seeds/
├── playbook.js
├── playbook.json
├── select-images.md
├── select-setting.md
└── files.mjs
```

For a research pipeline, the same structure can include prompts and several
scripts:

```text
rate-security/
├── playbook.js
├── playbook.json
├── resolve-rating-context.py
├── write-analysis.md
├── write-rating-raw-json.md
├── validate-rating.mjs
└── submit-rating.mjs
```

### Metadata

A typical `playbook.json` is:

```json
{
  "name": "Rate Security",
  "description": "Prepare evidence, analyze one security, validate its rating, and submit it.",
  "tags": ["REQUIRES-INPUT"],
  "cwd": "@/playbooks/artifacts/{{playbook-id}}",
  "timeout": 43200
}
```

Supported fields:

- `name`: display name; a folder defaults to its ID.
- `description`: purpose and expected input, for discovery and administration.
- `tags`: classification labels; these do not automatically create input fields.
- `runAs`: `"caller"` for the requesting user's context on manual runs, or
  `"global"` (the default) for the shared `clara` identity.
- `verbatimInputs`: optional array of folder input names whose values bypass
  tool-argument path shorthand expansion. Use this for literal testimony or
  other evidence; undeclared inputs retain their existing expansion behavior.
- `cwd`: execution and artifact directory. `{{playbook-id}}` is replaced with the
  current ID. A folder without `cwd` runs in its definition directory; specify
  the artifact path above when working files should live separately.
- `statePath`: optional JSON state file for declarative step/loop recovery.
- `timeout`: positive seconds for the folder's orchestrator step. Zero or absence
  leaves that step without a playbook-level deadline.
- `enabled`, `schedule`, and `schedulePolicy`: retained definition metadata.
  They do not schedule playbooks or disable manual execution. Scheduling controls
  are absent from the UI.

`statePath` is not a replacement for the per-run orchestrator checkpoint. Both
mechanisms are described under recovery below.

## The JavaScript orchestrator

`playbook.js` is the body of an async function. Top-level `await` is supported.
The runtime injects `prompt`, `run`, `tool`, `magi`, `playbook`, `process`, and
`console`, as well as CommonJS `require`, `module`, `exports`, `__filename`, and
`__dirname`.

`playbook.id` identifies the definition; `playbook.dir` is its folder.
`playbook.cwd` is its resolved working directory. Durable invocations also expose
`playbook.runId`, which remains the same when that invocation resumes. Use this
ID when creating a separate workspace for each run.
`__filename` is the orchestrator path and `__dirname` is the definition folder.
The working directory for helper processes is configured separately by `cwd`.

Keep intermediate data in ordinary JavaScript variables. Only the context
explicitly passed to each prompt is added to that prompt. This is how a
playbook avoids repeatedly returning every intermediate tool result to the
calling chat.

For text tasks without a main-model turn, call `call_slm` through
`toolResult()`. The [small language model guide](slm.md#calling-from-a-playbook)
shows caller-defined prompts and free-form responses.

```javascript
const context = JSON.parse(
  await run("resolve-rating-context.py", {
    env: { SYMBOL: process.env.symbol || "" },
    timeoutSeconds: 3600,
  }),
)

const analysis = await prompt("write-analysis.md", {
  context: { symbol: context.symbol, evidence: context.evidence },
  timeoutSeconds: 3600,
})

await run("save-analysis.py", {
  env: { SYMBOL: context.symbol, ANALYSIS: analysis },
  timeoutSeconds: 3600,
})
```

The final result is the **last completed helper's output**. `return` and
`console.log` do not replace that result. End with a helper that emits the
concise result the caller needs. Console messages are visible in run logs and
live output.

Use `finish(result)` to return a structured Clara tool result, including saved
image attachments. This is a checkpointed final helper: `read_playbook_run`
delivers attachments only after success and checks they belong to the reading
user's media library. Ordinary text and JSON outputs retain their existing format.

### `run(file, options)`

Runs a helper process and returns its stdout as text. `.js` and `.mjs` use Node,
`.py` uses `python`, and `.sh` uses `sh`. Other extensions fall back to Node.
A nonzero exit code fails the helper and includes stderr in the error.

Relative files are resolved in the definition folder. The default child
working directory is the playbook's resolved `cwd`. A relative `options.cwd`
is resolved against the definition folder; an absolute path is used directly.

Options are:

- `env`: string-valued environment overrides for that child.
- `cwd`: override its working directory.
- `timeoutSeconds`: positive seconds for this invocation; zero or absence adds
  no helper-specific deadline.

Children inherit the orchestrator environment and its inputs. They also receive
`CLARA_USER_ID`, `CLARA_DATA_DIR`, and `CLARA_APP_ROOT`. Changes to
`process.env` in the orchestrator carry into later `run()` calls; per-call `env`
values override them. A child cannot change its parent's environment.

Use stdout for results, for example `JSON.stringify(result)` in Node or
`json.dumps(result)` in Python. Diagnostic output belongs on stderr if the
caller will parse stdout as JSON.

### `prompt(file, options)`

Reads a prompt file, sends it through Clara's tool-capable model loop, and
returns text. Empty output fails the helper. With `outputType: "json"`, the
runtime parses/repairs JSON and returns normalized JSON text; use
`JSON.parse()` when the orchestrator needs a JavaScript value.

Options are:

- `context`: values substituted for exact `{{key}}` tokens in the prompt file.
  Strings are inserted directly; other values are JSON serialized.
- `outputType`: `"text"` or `"json"`.
- `useTools`: defaults to true. Set false for a data-only prompt that must
  neither advertise nor execute tools, such as legacy memory preparation.
- `systemPrompt`: override the helper's system prompt.
- `temperature`: override its temperature.
- `reasoningEffort`: override the run reasoning level for this prompt.
- `timeoutSeconds`: positive seconds for this prompt invocation.

Prompt-file substitution is simple literal replacement, not a JavaScript
expression language or the declarative step token system. Pass complex values
under a context key and reference that key exactly.

For example, `write-analysis.md` can contain:

```markdown
Analyze the long-term structural strengths and risks of {{symbol}}.
Use only the evidence below. State what remains uncertain.

{{evidence}}
```

Tool-capable prompts use Clara's permission-controlled tool loop. Data-only
prompts explicitly opt out with `useTools: false`; deterministic `tool()` and
`toolResult()` calls remain permission-controlled and are unaffected.

### `tool(name, args, options)`

Calls a built-in or connected MCP tool directly, without asking a model to
choose it. Its supported option is `timeoutSeconds`.

```javascript
const results = await tool(
  "media_list",
  {
    tags: ["identity-seed"],
    keywords: ["writing", "notebook", "seated", "side-braid"],
    fields: ["id", "filename", "description", "tags"],
    limit: 10,
  },
  { timeoutSeconds: 60 },
)
```

The return value is text. Structured Clara results are formatted as explanatory
text followed by JSON data and optional artifact sections. They are **not**
generally one JSON document. MCP results follow their tool's text contract.
Parse only a known result format, or pass the text to a helper/prompt that knows
that contract. Tool-level execution errors propagate according to the tool's
result contract; a successful helper return is not a universal business-success
validator.

Deterministic playbook `read_file` calls without paging arguments retain a
complete raw-file result. Model-facing file reads use Clara's paged interface.

### `runPlaybook(id, inputs)`

Runs an existing playbook as a durable child within the current execution,
without enqueuing it behind its waiting parent. It inherits the parent's user,
settings, Playbooks permissions, reasoning level, and cancellation signal. The child
has a stable run ID, its own checkpoints, logs and run history; the parent's
history records its child run ID. Recursive calls are rejected. Recovery reuses
a successful child's saved output or resumes an interrupted child with matching
definition, inputs and execution user. A failed child fails the parent.

The helper returns the child's final output as text. It requires a durable
parent run, and `run_playbook` must be allowed in the Playbooks profile.

### `toolResult(name, args, options)` and `finish(result)`

`toolResult` returns a structured built-in tool result instead of flattening
it into text. Its result, including attachment IDs and business status, is
checkpointed. Check `result.ok` before continuing.

With `{ durable: true }`, it executes through Clara's existing tool-job ledger
in wait mode. The call identity is stable across recovery: completed jobs return
their saved result, and started jobs with uncertain external outcomes are not
submitted again. Existing tool permissions and host resource reservations
apply. An uncertain image job fails the image playbook and preserves the
available receipt for inspection; it does not trigger another generation.

Call `await finish(result)` as the final helper to preserve its structured data
and attachments in the durable output. Failed results cannot finish successfully.

### `magi(file, options)`

Loads the configured `magi` agent, then runs the prompt with that agent's system
prompt and temperature. It accepts `context` and `timeoutSeconds` and returns
text through the same prompt/tool loop. A missing MAGI agent fails the helper.
It does not add Sentinel-specific tools or a separate orchestration language.

### Timeouts, errors, and exit

Each invocation receives its own timeout budget. A call repeated inside a retry
loop gets a fresh budget on every attempt. Sentinel's current research
orchestrators use 3,600 seconds per helper and 43,200 seconds for the whole
orchestrator. Those are explicit metadata/options, not Clara defaults.

Throw an error when a deterministic validator rejects the result after all
attempts. A child exit failure and a prompt without output also fail the run.
`process.exit(0)` ends the orchestrator cleanly; a nonzero exit is an error and
does not terminate Clara's server process.

## Identity images from a prompt

The bundled `identity-seeds` playbook selects owned reference images by their descriptions
and separates candidate catalogs by the media library's person field:

```json
{
  "playbook_id": "identity-seeds",
  "inputs": { "prompt": "Clara writing in a notebook, seated, with a side braid" }
}
```

The blocking `run_playbook` call returns its final JSON array directly.
`read_playbook_run` can inspect the retained result afterward. Its default purpose, `character`, and default person, `Clara`, return exactly
two image records with `id`, `filename`,
`description`, `tags`, and `url`, in the model-selected order, strongest match
first. The model always chooses the closest available references, even when the
catalog contains no close match for the scene. Tags do not score or rank images.

The pipeline creates `@/playbooks/artifacts/identity-seeds/<run-id>/` and calls
`media_list` with `tags: ["identity-seed"]`, `people: ["Clara"]`, `kind: "image"`, and only the `id`
and `description` fields. It follows every page and saves the complete candidate
catalog as `available-images.json`. The catalog uses the requesting user's media
library and excludes audio, untagged images, images without the specified person,
and other users' media. Optional `inputs.person` selects another character's
catalog using the same exact-label, case-insensitive filter. Optional `inputs.count`
requests one to ten distinct references (default two); `inputs.kind` selects
`human` (default) or `dog` criteria. Generation planning supplies the allocated
count and entity kind. Dog selection judges recognizable coat, markings, muzzle,
ears, proportions and viewpoints instead of human hairstyle and clothing.

The `slm` router alias receives the complete scene prompt and candidate descriptions,
with short `REF1`, `REF2`, etc. labels instead of asset IDs. It chooses exactly the requested number of best-matching identity references using the
described face visibility, viewing angle, pose, expression, hairstyle, and
clothing. The references need not depict the requested activity or setting. It returns the selected labels in ordinary text. Playbook code accepts labels in
plain prose, CSV or JSON, resolves them to asset IDs, and writes
`selected-image-ids.json` itself. The model does not call tools or write files. It never omits references because the scene
has weak matches.

Deterministic file validation reads the saved IDs, enforces the requested count of unique
IDs from the candidate catalog, and preserves their order. `media_get` resolves
each selected image's current metadata and verifies that it remains an image
with the `identity-seed` tag and specified person in the caller's library. The final response is built
from those resolved records rather than model-written metadata.

The final helper saves `result.json` and emits that same JSON as the playbook
output. Its output is checkpointed before the orchestrator removes the run
folder. Checkpointed helper reads allow recovery even after that folder has been
deleted. The runtime retains the checkpoint until the completed output event
has been acknowledged by the durable runner. Failed runs retain their folder
and checkpoint for inspection; a new invocation receives a different run ID.

### Automatic home references

The same selector supports `inputs.purpose: "home-setting"`, with person defaulting
to `house`. Both generation playbooks call this through their shared reference planner
before allocating character slots; Clara still makes just one generation playbook call
with the original scene prompt. No setting argument or manual image IDs are required.

The candidate query requires `identity-seed` and `people: ["house"]`. A separate
setting-selection prompt judges whether the scene establishes the household's home or
garden and, if it does, chooses the single most useful environment description:

- Coffee at an unspecified table uses the home's dining-table/coffee-area view.
- Washing dishes in her kitchen favors a view showing the sink.
- Relaxing in her garden chair favors the hanging-chair garden view.
- An explicit cafe, hotel, beach, someone else's home or other outside location
  takes precedence over a domestic activity and receives no house reference.
- An isolated mug or chair does not establish home; deliberately ambiguous,
  abstract and unspecified portrait settings receive no house reference.

This is model judgment from the scene and descriptions, not keyword matching or
tag-count ranking. When home applies, it always chooses one closest available
reference, even if the exact area or object is absent. A weak scene match does
not justify skipping that reference.

The SLM returns a single reference label for home or `NONE` otherwise.
Playbook code writes `setting-selection.json` containing
`{"use_home":true,"image_ids":["owned-house-image-id"]}` or, for another setting,
`{"use_home":false,"image_ids":[]}`. Deterministic validation requires a boolean
decision, exactly one candidate ID when true and none when false, then resolves
and revalidates the metadata. The final output remains an array of image records:
one for home, none for another setting. These records supplement subject references
and reserve one slot in the backend reference budget. Home selection applies to
people and dogs whether or not Clara is present.

If the caller has no tagged house images, the selector returns no environment
reference without an SLM call. Generation continues with the requested subjects'
references; another user's house is never used. Character selection requires the
allocated number of distinct eligible images. Existing assets must carry the appropriate person
label (the entity's configured catalog label or `house`) as well as `identity-seed`; filename prefixes alone do
not establish eligibility. No metadata migration or automatic retagging is performed.

Source: [orchestrator](../data/playbooks/identity-seeds/playbook.js),
[image-selection prompt](../data/playbooks/identity-seeds/select-images.md),
[setting-selection prompt](../data/playbooks/identity-seeds/select-setting.md), and
[file helpers](../data/playbooks/identity-seeds/files.mjs).

## Household entities and reference planning

The existing `generate-clara-image` and `generate-clara-video` IDs now support
people, dogs and mixed groups. Their optional `inputs.entities` is a native JSON
array of names. Omission defaults to `["Clara"]`; explicit `[]` requests no
identity subjects, producing a scene with style and an automatic house reference
when applicable. It does not remove subjects from the original scene text or
invent identity references for unnamed subjects.

```json
{
  "playbook_id": "generate-clara-image",
  "inputs": {
    "prompt": "Daphne and Aristeidis drinking coffee at the table.",
    "entities": ["Daphne", "Aristeidis"]
  }
}
```

Both parents call the durable `generation-references` child. It resolves metadata,
counts owned image catalogs, asks `identity-seeds` for the automatic home decision,
allocates subject slots deterministically, and calls that same selector once per
resolved entity. Only reference selection uses an agent; scene text is never rewritten.
Optional `inputs.count` on either generation playbook requests that many identity
references per subject (1–10), overriding registry counts. Omission uses two per
subject. The automatic house
reference is additional. Explicit counts still need enough owned images and must
fit the existing image/video reference capacity. For example,
`{"prompt":"Clara reading at a cafe","count":4}` requests four Clara references.

### Names, aliases and adding entities

[data/reference-entities.json](../data/reference-entities.json) defines canonical
IDs, display names, media-library `person` labels, aliases, `human`/`dog` kinds and
optional identity instructions. Current catalog labels are `Clara`, `Aristeidis`
and `Daphne`. Aliases include `Κλάρα`, `Aristath`, `Ari`, `Αριστείδης`, `Dafni` and
`Δάφνη`. Resolution uses Unicode NFKC normalization, trimmed case-insensitive
matching and normalized Greek sigma. Canonical IDs also resolve as names.
Aliases for the same entity deduplicate in first-occurrence order. Relative
names such as `me` are not inferred. Unknown names and ambiguous configured
aliases are errors, never substitutions with Clara.

Caller-specific metadata lives in
`<CLARA_DATA_DIR>/users/<user-id>/reference-entities.json`, merged over bundled
entries by ID. A new dog needs owned images with `identity-seed` and its `person`
label, plus metadata such as:

```json
{
  "version": 1,
  "entities": [
    {
      "id": "example-dog",
      "name": "Example dog",
      "person": "Example dog",
      "aliases": ["Example nickname"],
      "kind": "dog"
    }
  ]
}
```

These names are illustrative. Use the dog's actual catalog name. New entities
default to a minimum of one and a preferred count of three references; optional
`minimumReferences`, `preferredReferences` and `instructions` customize metadata.
Counts must be positive integers, preference must cover the minimum and cannot
exceed ten. Generation `inputs.count` overrides minimum and preferred counts for every
requested subject; its default is two.
The planner never modifies assets or borrows a different person's or user's pool.

### Allocation and prompt roles

Image generation has ten image slots; video has nine. A selected house reference
reserves one slot. Each subject receives the requested `count` of identity
references (default two), and every requested entity remains represented. A
subject needs that many distinct eligible images; pass `count: 1` when only one
portrait per subject is wanted. Missing required catalogs or a total allocation
exceeding capacity fail with the affected entity or backend limit identified.
Weak scene matches still select the closest eligible images.

Subject groups remain in requested order, with each group's selected images
strongest match first. The house image comes last. Shared assets tagged for more
than one requested person use one backend slot and map each role to the same
label. Allocation conservatively reserves each subject's requested slots before
this deduplication; it does not search for shared assets to fit oversized groups.

The generation and selector definitions declare literal scene/entity inputs in
`verbatimInputs`, so tool-argument path expansion cannot rewrite text containing
`@/`, `~/` or `PLAYBOOK_CWD`. The original prompt, including whitespace, remains
intact. Composition appends
style and entity-specific identity/anatomy instructions. Actual ordered IDs derive
`<imageN>` or `<Picture N>` labels; each role explicitly names its subject.
Human anatomy applies to named humans and canine anatomy to named dogs. References
are identities and environments, not extra subjects, panels, a collage or a
mandatory opening frame. Video motion supports relevant hands, paws and objects
and maintains each subject's identity and environment across the clip.

Both playbooks default to the named `clara-anime` preset. Its illustration style
is shared, while long auburn hair and its rendering instructions live only in
Clara's entity metadata. Calls excluding Clara do not add her identity or hair.
The legacy `generate_clara_animation` tool retains its fixed Clara visual profile;
generic playbooks use that profile only for existing video numeric defaults.

### Durability and working files

Each parent, planner and selector owns a separate run-ID folder beneath
`@/playbooks/artifacts/<playbook-id>/`. Catalogs, metadata/style snapshots,
allocation and selected files stay inside runs, outside Clara's conversational
context. The prepared request freezes resolved identities and style; allocation,
selection order and composed arguments are checkpointed. Durable child identities,
caller execution, permissions and reasoning level are inherited.

Recovery reuses saved successful children and accepted generation receipts, even
when cleaned working files or parent call checkpoints are missing. It does not
repeat completed selections or submit another generation. Cancellation propagates
to pending jobs. Successful runs remove working folders; failed runs retain them
and available receipts for inspection. Source references and generated assets
remain in the caller's media library.

Source: [shared planner](../data/playbooks/generation-references/playbook.js),
[planner helpers](../data/playbooks/generation-references/files.mjs),
[human selector](../data/playbooks/identity-seeds/select-images.md), and
[dog selector](../data/playbooks/identity-seeds/select-dogs.md).

## Generate an image of Clara

The retained `generate-clara-image` ID accepts required `inputs.prompt`, optional
`inputs.entities`, and optional named `inputs.style`. Omitted or blank style uses
`clara-anime`; unknown styles fail before selection or generation. The playbook
resolves the shared plan's owned IDs to local paths in the same order and calls
`generate_image` through the existing durable job ledger with normal generation
settings. Filenames use the sole entity's ID or a generic image prefix for groups
and empty entity arrays. Captions name the requested canonical subjects.

`read_playbook_run` returns the saved caller-owned image attachment with asset ID
and URL metadata. No manual media search or reference IDs are required.

Source: [orchestrator](../data/playbooks/generate-clara-image/playbook.js),
[file helpers](../data/playbooks/generate-clara-image/files.mjs), and
[anime preset](../data/image-styles/clara-anime.json).

## Generate a video of Clara

The retained `generate-clara-video` ID accepts the same prompt, entities and style
contract, plus existing video controls. It sends selected IDs directly to
`generate_video`; no intermediate image is generated. Scene text remains verbatim
inside `Action and setting:`. Captions name the requested canonical subjects.

```json
{
  "playbook_id": "generate-clara-video",
  "reasoning_effort": "low",
  "inputs": {
    "prompt": "Daphne and Aristeidis drink coffee at the table.",
    "entities": ["Daphne", "Aristeidis"],
    "duration_seconds": 6,
    "width": 1024,
    "height": 608,
    "include_audio": false
  }
}
```

Omitted duration, width, height and steps keep the visual profile's defaults:
four seconds, 1024 by 608 and five steps. Audio defaults to true; false requests
a silent clip. Numeric and boolean controls accept native JSON values or scalar
string forms. Existing dimension and native-frame duration rules are validated
before reference selection. Optional `steps`, `guidance`, `seed`, `negative_prompt`,
`sampler`, `scheduler` and `reference_image_size` still reach the generator.
Sampler/scheduler rules and backend limits remain authoritative;
see [video generation](videos.md).

The durable video job retains its GPU reservation while pending. Transient
observation failures keep tracking the original receipt; recovery never resubmits
it. `read_playbook_run` returns the owned playable MP4 attachment, asset ID and
URL, backend job ID, preview asset ID and URL, duration and resolution.

Source: [orchestrator](../data/playbooks/generate-clara-video/playbook.js),
[file helpers](../data/playbooks/generate-clara-video/files.mjs), and
[video defaults](../data/video/clara-visual-profile.json).

## Patterns from Sentinel's research playbooks

### Collect, distill, then write

`analyze-security` resolves a security and cached profile, creates research
queries, and repeats bounded search/fetch/extract work for each query. It uses
ordinary JavaScript `if` and `for` statements. Each iteration passes compact
context to the next helper instead of expanding one indefinitely growing chat.

It then aggregates and distills the security-specific and external-context
branches independently, writes the full report, and writes a shorter summary.
The external-context branch uses an explicit recent time range. This pattern
keeps time-window selection and persistence deterministic while letting prompts
perform research and synthesis.

In Clara, replace Sentinel's search names with the connected canonical MCP names
or a uniquely resolvable raw child name. Supply the service configuration and
script dependencies explicitly. Clara's child environment does not automatically
provide `SENTINEL_*` variables.

### Validate and retry with feedback

`rate-security` builds an evidence pack, writes an analysis, and attempts a
rating up to five times. A script validates/repairs each candidate. Its feedback
is passed to the next prompt, and submission happens only after validation.
`rate-portfolio` follows the same pattern with up to three attempts and an
expected set of symbols.

An adapted orchestrator skeleton is:

```javascript
let validation
let feedback = ""
for (let attempt = 0; attempt < 3; attempt++) {
  await prompt("write-candidate.md", {
    context: { subject: process.env.subject || "", feedback },
    timeoutSeconds: 3600,
  })
  const raw = await run("validate-candidate.mjs", { timeoutSeconds: 3600 })
  validation = JSON.parse(raw)
  if (validation.ok) break
  feedback = raw
}
if (!validation?.ok) throw new Error("Candidate did not validate after three attempts")
await run("submit-candidate.mjs", {
  env: { CANONICAL_JSON: JSON.stringify(validation.canonical) },
  timeoutSeconds: 3600,
})
```

The referenced scripts/prompts are application-specific dependencies. Make the
submission helper safe to retry, using a business identifier or deduplication
key supported by its destination. A checkpoint cannot make an external write
and local checkpoint recording one atomic transaction.

### Small deterministic wrappers

`refresh-securities-universe` runs a single Python helper and logs its JSON
summary. Sentinel's `schedule-next-security-analysis` and
`schedule-rate-portfolio` run small selector/enqueue helpers. These demonstrate
that a playbook can be a thin deterministic wrapper, not a mandatory LLM call.
Their time/freshness policies remain Sentinel behavior; Clara does not recreate
that scheduler.

## Markdown playbooks

A Markdown definition starts with frontmatter and contains `--- step` blocks.
Metadata is a strict line-oriented format whose values are JSON-style scalars
or arrays; it is not general nested YAML. Unknown keys, duplicate keys, and
invalid step shapes are rejected.

A complete two-step definition is:

````markdown
---
id: "summarize-input"
name: "Summarize Input"
enabled: false
schedule: null
cwd: "@/playbooks/artifacts/{{playbook-id}}"
---

--- step
id: "read"
type: "tool"
tool: "read_file"

---

```json
{ "path": "PLAYBOOK_CWD/input.md" }
```

--- step
id: "summarize"
type: "prompt"
outputType: "text"
dependsOn: ["read"]

---

Summarize these notes clearly:

{{read.output}}
````

### Step fields and types

Every step has an `id` and a `type`. Common optional fields are `label`,
`dependsOn`, `timeout` in seconds, `resumePolicy`, and `idempotencyKey`.
Dependency ordering is resolved within each step list. Duplicate IDs, missing
references, self-dependencies, and cycles are lint errors.

Supported types:

- `prompt`: its body is the prompt; optional `outputType` is `text` or `json`.
- `magi`: prompt body evaluated using the configured MAGI agent.
- `shell`: a fenced Bash body supplies the command; optional `cwd` changes its
  working directory and optional `outputType` normalizes JSON output.
- `tool`: `tool` names the tool and a fenced JSON body supplies its arguments.
  Arguments receive path and output substitution before the direct call.
- `orchestrator`: `file` points to an async JavaScript orchestrator.
- `condition`: `question` is answered yes/no by the model; child steps use the
  condition's ID as `parent` and `branch: "yes"` or `branch: "no"`.
- `loop`: use exactly one of `stepId` (an earlier output) or `itemsFrom` (a file
  path). `parseAs` is `json-array` or `lines`, and `concurrency` defaults to one.
  Child steps use the loop ID as `parent` and `branch: "body"`.
- `until`: repeat body steps up to `maxIterations`. Choose either a model
  `condition`, or a deterministic `stopStepId`, optional `stopPath`, and scalar
  `stopEquals`. The stop step must belong to the body. Child steps use `parent`
  and `branch: "body"`. Reaching the limit without success fails the step.

For nested steps, `parent` and `branch` are Markdown structure fields. They
become nested `yes`, `no`, or `body` arrays in the internal/API definition.
The loop source is parsed as an actual JSON array in `json-array` mode; each
non-string item is serialized for substitution. In `lines` mode, empty lines
are removed. Parallel loops cannot use `statePath` durable state.

### Nested control-flow syntax

For example, a JSON-producing root step can drive a sequential loop:

````markdown
--- step
id: "symbols"
type: "shell"
outputType: "json"
---

```bash
printf '%s' '[{"symbol":"AAPL"},{"symbol":"MSFT"}]'
```

--- step
id: "each-symbol"
type: "loop"
stepId: "symbols"
parseAs: "json-array"
concurrency: 1

---

--- step
id: "summary"
type: "prompt"
parent: "each-symbol"
branch: "body"

---

Summarize the supplied evidence for {{item.symbol}}. If no evidence was supplied,
state that research is needed rather than inventing a financial assessment.
````

A conditional branch is attached through the same parent/branch fields:

````markdown
--- step
id: "review-needed"
type: "condition"
question: "Does the previous output require further review?"
---

--- step
id: "review"
type: "magi"
parent: "review-needed"
branch: "yes"

---

Review the previous output and explain its unresolved assumptions.

--- step
id: "skip-review"
type: "shell"
parent: "review-needed"
branch: "no"

---

```bash
printf 'No further review requested'
```
````

For deterministic retry completion, a validator step produces JSON and an until
step tests its field. This minimal example succeeds on its first iteration;
replace the shell body with a real validator to retry actual candidates:

````markdown
--- step
id: "retry-until-valid"
type: "until"
stopStepId: "validate"
stopPath: "valid"
stopEquals: true
maxIterations: 3
---

--- step
id: "validate"
type: "shell"
parent: "retry-until-valid"
branch: "body"
outputType: "json"

---

```bash
printf '%s' '{"valid":true}'
```
````

These are step-block examples; prepend the frontmatter shown above to make a
standalone definition. `maxIterations` defaults to ten when omitted. Folder
orchestrators can express equivalent control flow with native JavaScript;
Markdown control flow uses these explicit child relationships.

### Output substitution

Declarative prompts, shell commands, and tool arguments support:

- `{{step-id.output}}`: the prior step's raw output.
- `{{step-id.json}}`: its raw output encoded as a JSON string literal.
- `{{step-id.field}}`: a top-level field from JSON output.
- `{{step-id.field.json}}`: that field encoded as a JSON literal.
- `{{item}}`, `{{item.field}}`, and `{{item.field.json}}`: current loop input.
- `{{outer.item}}` and additional `outer.` prefixes: enclosing loop input.

A required token that cannot be resolved fails the step. Add `?` inside a token
when absence is intentional, such as `{{previous-draft.output?}}`. JSON-encoded
optional values become an empty string literal when missing. Arbitrary
expressions and nested field paths are not supported by this substitution
syntax.

## Paths and artifacts

`@/` means the shared Clara data root (`~/.clara`); `~/` means the service
owner's OS home. A Markdown playbook without `cwd` defaults to
`~/.clara/playbooks/artifacts/<id>/`. Folder defaults are described above.

Inside playbook-aware path strings:

- `PLAYBOOK_CWD` and `Playbook_CWD()` expand to the current working directory.
- `Playbook_CWD("other-id")` resolves another playbook's configured directory,
  or its canonical default when it does not exist yet.

These are path substitutions, not environment variables automatically exported
to every child. `$PLAYBOOK_CWD` and `${PLAYBOOK_CWD}` remain shell environment
references; set them explicitly through `run(..., { env })` when needed.

The runtime creates a `.work` directory under the resolved working directory.
Use artifacts for full evidence and reports, and return only a compact result
or file/reference IDs to the conversation.

## Queue, history, and recovery

The queue executes one playbook at a time, in priority order and then creation
order. Requested work does not wait for the conversation model to become idle.
Clara records queue items and durable runs in server-owned `playbook-runtime/` files:

- Queue records retain inputs, source ID, run identity, priority, eligibility, ordering, claim/start/finish timestamps and status.
- Run records retain definition ID/hash, requesting and run-as identities, current step, inputs, artifact references and errors.
- Step records retain exact loop-instance IDs, timeout, retry/resume policy, idempotency and saved outputs.
- Per-run events retain structural payloads, their original ordering and IDs. Direct saved-output references avoid scanning event history during recovery.

See [playbook runtime storage](playbook-runtime-storage.md) for durability, migration and rollback.

Run states are `queued`, `running`, `waiting`, `succeeded`, `failed`, `cancelled`,
and `interrupted`. The UI's live event stream and console output are distinct
from the durable structural event history. Its in-memory replay buffer is
bounded; old live events can be truncated while durable step outputs remain.

On startup, claimed/running explicit queue items are requeued and interrupted
runs/steps are recovered. Completed declarative step instances are reconstructed
from succeeded steps and `node:complete` outputs and skipped on resume. Loop
instance paths distinguish separate iterations.

Orchestrator helpers use per-run `.work/orchestrator.<run-id>.json` checkpoints
with sequential keys `call:0`, `call:1`, and so on. On replay, the JavaScript body
starts again and completed helpers return cached output without repeating their
side effects. A cleanly completed orchestrator deletes its checkpoint. Abandoned
checkpoints older than seven days are pruned when another orchestrator run opens
that work directory; the current run is retained.

Keep the order of helper calls deterministic across retries/recovery. Logic
based on time, randomness, mutable external state, or uncheckpointed side effects
can cause replay to follow a different call sequence. Use stable inputs and
helper-returned values to decide branches. Sequential `await` is the established
pattern in the Sentinel examples.

The optional `statePath` file records step/loop state independently, with atomic
writes. Sequential loops can resume their active item and rewind producer steps
needed by an interrupted child's templates. It cannot be combined with parallel
loop execution.

An interrupted step marked `non_resumable` fails recovery rather than replaying
unknown side effects. `auto` and `idempotent` permit the runner's resume handling;
`idempotencyKey` is recorded metadata, not a universal exactly-once guarantee for
external services. Checkpointing after an external write leaves a crash window.
Use idempotent destination APIs and their own deduplication where necessary.

The worker compares the stored definition hash before resuming started work.
A changed definition fails recovery instead of guessing. The hash covers the
normalized ID, working-directory declaration, run-as scope, and step definitions,
plus the source contents of folder scripts and Markdown prompts. Hidden runtime
checkpoint directories and display metadata are excluded. Keep the complete definition folder
stable while a run is in progress. Cancel and start a fresh run after substantial
edits.

## Explicit enqueue and completion hooks

`POST /api/playbook-queue` accepts one item, an array, or `{ "items": [...] }`:

```json
{
  "playbook": "rate-security",
  "inputs": { "symbol": "AAPL" },
  "title": "Rate AAPL",
  "dedupeKey": "rate-security:AAPL",
  "priority": 10
}
```

The active deduplication key prevents duplicate queued/running work. The default
owner is `clara`. `eligibleAt` and `eligible_at` are rejected: delayed scheduling
has been removed. Do not treat this endpoint as a cron scheduler.

Device settings may configure `postRunHook: { "playbookId": "..." }`. For queued
(non-manual) runs, the original completion hook enqueues the configured playbook
once per step log, with a deduplication key. Inputs include `run_id`, `step_id`,
`step_label`, `step_path`, and `step_log_path`. Errors are logged without changing
the parent result. It is a completion callback, not a timer. Manual tool/UI runs
do not fire the hook; a hook does not call itself.

## HTTP interfaces

All APIs use Clara's normal authentication and authorization. The model-facing
run tool returns a durable ID; the run HTTP endpoint instead streams SSE.

- `GET /api/playbooks`: list serialized definitions, including invalid entries
  that remain editable.
- `POST /api/playbooks`: create a Markdown definition from `name`.
- `GET /api/playbooks/<id>`: read definition and editable source under `markdown`.
- `PUT /api/playbooks/<id>`: save `{ "markdown": "..." }`. For a folder, that
  source is the orchestrator JavaScript despite the transport field name.
- `DELETE /api/playbooks/<id>`: delete a user definition/override.
- `GET /api/playbooks/<id>/files`: list sibling files.
- `POST /api/playbooks/<id>/files`: create a sibling file with `name` and `content`.
- `GET`, `PUT`, and `DELETE /api/playbooks/<id>/files/<file>`: read, save
  `{ "content": "..." }`, or delete a non-protected sibling.
- `PUT /api/playbooks/<id>/meta`: patch folder metadata; omitted fields remain
  unchanged and null clears supported optional fields.
- `GET /api/playbooks/<id>/validate`: lint the loaded definition.
- `POST /api/playbooks/<id>/run`: start with optional `{ "inputs": {...},
"reasoning_effort": "medium" }`; returns SSE and an `X-Playbook-Run-Id` header.
- `GET /api/playbooks/<id>/run`: reconnect to the active run's stream.
- `DELETE /api/playbooks/<id>/run`: cancel its queued/running work.
- `POST /api/playbook-queue`: explicit single or batch enqueue.
- `GET /api/runs` and `GET /api/runs/<run-id>`: unified durable run history.

`npm run eval:playbook -- <id> [base-url]` runs the validation API using the
local service credential. Validation checks metadata, step structure, IDs,
dependencies, and references represented by that structure. It does not execute
scripts, prove prompt quality, validate every JavaScript sibling, or verify
external service availability.

See the generated [API inventory](api-routes.md) and [tool catalog](tool-catalog.md).

## Troubleshooting and implementation map

If a run cannot start, check its definition lint result, configured default
model, active duplicate run, and Playbooks tool permissions. If a helper fails,
inspect its stderr or structured error and the corresponding run event. If
results are large, distill them inside the playbook and leave full evidence in
artifacts. If a resumed run rejects a changed hash or `non_resumable` step,
inspect its partial result and start a fresh run deliberately.

Implementation:

- [Definitions and overlays](../src/lib/server/playbooks/definitions.ts),
  [folder file editing](../src/lib/server/playbooks/folder-files.ts), and
  [loader](../src/lib/server/playbooks/loader.ts).
- [Orchestrator helpers](../src/lib/server/playbooks/orchestrator-runner.ts),
  [declarative executor](../src/lib/server/playbooks/executor.ts), and
  [execution engine](../src/lib/server/playbooks/execution-engine.ts).
- [Queue worker](../src/lib/server/playbooks/queue-worker.ts),
  [manual runs](../src/lib/server/playbooks/manual-runs.ts), and
  [run store](../src/lib/server/playbooks/runtime-files/store.ts).
- [Model-facing tools](../src/lib/server/tools/playbooks.ts),
  [shared client](../packages/clara-shared/src/client.ts), and
  [Playbooks UI](../apps/clara-web/src/routes/Playbooks.tsx).
