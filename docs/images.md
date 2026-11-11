# Image generation, editing, and attachments

`generate_image` and `edit_image` execute the editable `generate-clara-image`
playbook. Its recipe selects a pipeline implementation and model. Pipeline
preparation resolves prompts, sampling, adapters and editing controls in Go.
Pipeline scripts own model loading and backend interaction. Clara Core runs the selected script durably, stores its image,
returns an attachment, and sends it to the phone display.

The current implementation is Krea2. Changing implementations requires editing
playbook files and provisioning the required runtime, without modifying Core.
An implementation can use a backend other than ComfyUI.

## Playbook files

- `recipe.json` defines model IDs, names, weight references, sampling defaults,
  the default model and identity subjects, and pipeline script entrypoints.
- Each pipeline declares `prepare`, `render`, `config`, and its required `files`.
  An optional `snapshot` script reduces definitions to the selected entries before checkpointing. An optional `describe` script checks installation readiness without loading a
  model. The current pipeline selects `native:krea2` for preparation/snapshots,
  with `krea2.py` for rendering and `krea2.json` for editable configuration.
- `krea2.json` owns Krea2's encoder, VAE, ReID adapter, runtime paths, custom
  nodes, default presets, controls, and tool properties.
- `presets.json` defines named adapter combinations, descriptions, keywords, and the adjustable adapter.
- `adapters.json` maps content-adapter IDs to weights and strengths.
  It also contains style LoRAs, tags, descriptions, required triggers, and compatibility.
- `tools.json` supplies common tool schemas and instructions. Core fills model
  and control choices from the selected pipeline definitions. The media library
  reads the same definitions, including labels, ranges, and option defaults.
- `playbook.js` calls the native Go preparation helper. The pipeline's
  preparation script composes its resolved request; its render script produces
  the image.

Recipes may still select custom JavaScript, Python or shell preparation scripts.
JavaScript preparation uses the existing Go-hosted engine. Select such a script
in `prepare` and include it in `files`; the selected source is frozen with the
request. The built-in native preparation reads the same editable definitions.

Custom entries belong in `~/.clara/playbooks/generate-clara-image/adapters.json`
and `presets.json`. Override catalogues
are authoritative and are preserved during deployment. The engine loads entries
from either catalogue in the same way.

Effective user overrides take precedence over bundled files. New requests read
those overrides. Existing runs and saved images retain their selected scripts
and resolved configuration.

## Failures and cancellation

Use `tool_job_status`, `tool_job_wait`, and `tool_job_cancel` to observe or stop
background work. Never resubmit an accepted or uncertain request to poll it.

## Script boundary and recovery

Preparation receives `REQUEST` and optional `IMAGE_SOURCE` JSON.
It returns the operation, prompt, model ID, optional source path, filename,
alt text, pipeline inputs, and provenance parameters.

Core dispatches the existing private `image_render` job. Pipeline scripts request
GPU admission from the inference router when needed; the generic job makes no
hardware reservation. It restores the frozen
pipeline files into a job-specific directory and invokes the render script with
`IMAGE_REQUEST_FILE` pointing to its resolved inputs. `CLARA_APP_ROOT` identifies
the application installation. Scripts return JSON containing `path`, `mimeType`,
optional effective `parameters`, and an optional `job_id`. Core verifies the
image bytes and stores them through the existing asset system. A failed script may
return `{ "error": "...", "outcomeUnknown": false }` with a nonzero exit status
to report a definite rejection. Interrupted scripts without that evidence retain
an uncertain outcome.

A render script must durably retain submission state before external effects
and write its output receipt atomically. On restart it must recover that work
rather than submit an accepted or uncertain generation again. `run()` alone
only checkpoints after a script returns.

Krea2 uses the inference router's registered `image` worker. The router executes
its frozen worker script in the supervised media process group, cleans up the
worker and restores inference. Krea2 retains the actual seed, settings, workflow,
output image, and completion receipt. Recovery waits for confirmed router
restoration before publishing retained output. Core also checkpoints the result
in the existing `image-submission.json` payload so storage failures can recover
without generating again. Asset publication uses the existing produced-media
recovery helper and a stable asset ID, so a lost storage reply cannot publish a
second asset. Successful asset storage permits removal of temporary
render files. Display failure leaves the saved image successful.

Regeneration reuses the saved implementation and resolved inputs. Krea2 requests
a new seed while preserving the original model, identities, encoder, VAE,
adapters, strengths, style, dimensions, and sampling. Current catalog changes do
not reinterpret saved requests. A source hash prevents a changed local file from silently becoming a different
regeneration input. Missing historical inputs produce an actionable
repair message; they are never replaced with today's defaults.

## Current Krea2 behavior

Generation exposes three arguments: `prompt`, `presets` and
`orientation`. Only `prompt` is required. `presets` retains the existing ordered
`{id, strength?}` objects. `orientation` accepts `landscape`, `portrait` or `square`;
omitting it uses `krea2.json`'s configured default. Models, filenames,
sampling settings remain available internally and in the
manual editor, without being shown as generation tool arguments.

The orientation mapping is editable in `krea2.json`:

```json
{
  "defaults": { "orientation": "landscape" },
  "orientations": {
    "landscape": { "width": 1344, "height": 768 },
    "portrait": { "width": 768, "height": 1344 },
    "square": { "width": 1024, "height": 1024 }
  }
}
```

Explicit numeric dimensions from manual editing take precedence over this mapping.
Image editing keeps its existing tool arguments and source-derived sizing.
Generation uses the supplied prompt. Include appearance details in that prompt when wanted. Editing requires `instruction` and one `input_path`, an owned asset or
local PNG/JPEG/WebP image of at most 32 MiB. Editing derives appearance from that
source and adds no automatic text identity.

The initial models are Moody Krea2 v3 FP8 (`krea`), original Turbo FP8
(`krea-2-turbo-original-fp8`), Krea-2 Q8 (`krea2`), and Wild Turbo Q8
(`krea-wild`). They use the configured Quiho FP8 encoder and original Krea VAE.
Defaults are 1344×768, Euler/simple, a random seed, and 8 steps/CFG 1; Krea-2 uses
52 steps/CFG 3.5. Editing fits the source within a 1024-pixel edge and rounds to
multiples of 32 unless dimensions are explicit. Current dimensions support
multiples of 32 from 64 through 4096, subject to available memory.

`presets` selects an ordered list of named combinations from `presets.json`:

```json
{
  "presets": [
    { "id": "watercolor", "strength": 0.7 },
    { "id": "cel-anime", "strength": 0.4 }
  ]
}
```

Each strength replaces only its preset's `strength_adapter`; other strengths stay
fixed. Omitted strengths use the preset's configured values. Keywords and adapter
triggers are appended once automatically. If presets share an adapter, the later
preset determines its strength and position; the adapter loads once. Strength
zero disables an adapter and its associated keywords. Editing retains ReID independently.

## Image presets

Each preset has a `kind`: `style`, `content`, or `scene`. A scene preset can combine
style and content adapters with scene keywords. These kinds group the context
catalogue and manual editor; any kinds can be combined, including multiple styles.

The active CONTEXT template guards image guidance with `{{IMAGE_AVAILABLE}}` and
places preset data with `{{IMAGE_STYLE_PRESETS}}`, `{{IMAGE_CONTENT_PRESETS}}` and
`{{IMAGE_SCENE_PRESETS}}`. Default preset selections use `{{IMAGE_DEFAULT_PRESETS}}`. Edit headings, guidance and placement directly in
`~/.clara/CONTEXT*.md`; nothing is appended outside the template.
Clara receives preset IDs and descriptions grouped by kind. Her image tools
accept `presets: [{id, strength?}]`. Raw adapters, strengths and trigger words stay
out of her selection catalogue. Both image generation and editing use the same list.

`presets.json` starts with two style presets: Watercolor (Realism Engine 0.8 +
Softwatercolor 1) and Cel Anime (Retroanime 1). Maintain Clara’s catalogue in
`~/.clara/playbooks/generate-clara-image/presets.json`:

```json
{
  "id": "watercolor",
  "name": "Watercolor",
  "kind": "style",
  "description": "Soft Art Deco watercolor with natural faces and fine detail.",
  "adapters": [
    { "id": "realism-engine", "strength": 0.8 },
    { "id": "softwatercolor", "strength": 1 }
  ],
  "keywords": ["Art Deco watercolor style"],
  "strength_adapter": "softwatercolor"
}
```

Selecting Watercolor at 0.7 uses Realism Engine at 0.8 and Softwatercolor at 0.7.
Omitting `presets` uses `krea2.json` defaults (Watercolor), with optional model
overrides. An explicit `[]` disables presets. Each request freezes its selected
presets, resolved adapters and weight hashes; later edits do not reinterpret queued
work or regeneration.

The manual image editor also retains the ordered `adapters` control for experiments.
Editing preset selections clears manual adapters; editing adapters clears presets.
An explicit manual adapter list takes precedence; `[]` uses no optional adapters.
The `agent: false` field flag keeps manual adapter controls out of Clara's tool
schema and context while retaining them in the editor. A property-level
`agent: false` hides a setting for one operation, such as generation, while
leaving its pipeline and editing support intact.

The single `adapters.json` catalog uses this entry format:

```json
{
  "id": "darkbrush",
  "name": "Darkbrush · ink wash",
  "kind": "style",
  "pipeline": "krea2",
  "tags": ["ink", "wash", "monochrome"],
  "description": "Monochrome ink wash. Start at strength 1 and reduce when combining strong styles.",
  "filename": "krea2_darkbrush.safetensors",
  "strength": 1,
  "always_load": false,
  "triggers": ["monochrome ink wash style"]
}
```

IDs must be unique. Optional `models` lists compatible model IDs. `kind` describes
an entry's role; it does not limit how many styles can be selected. Put exact
required phrases in `triggers`; the playbook appends them once in selection order.
Explain optional words, alternatives, and combination advice in `description`.
Use this metadata while building presets or experimenting in the manual editor.
No wording is inferred from tags or descriptions.

`always_load: true` locks an adapter to its catalog strength for compatible
models. It is included after optional adapters, even with an empty manual list,
and presets cannot override it. The manual editor shows it as locked, with no
strength, ordering or removal controls available. Omit this flag for optional
adapters. Trigger text still comes only from `triggers`.
Explicitly regenerating an older saved image adds today's locked adapters while
retaining its other recorded choices. The resulting request freezes that
selection; later catalog edits do not change accepted or queued jobs.

Adding catalog metadata does not download weights. Install and qualify actual
weights through the existing bundle/provisioning path. New requests read the
editable catalog. Queued work and saved images retain only their selected entries
and qualified weight identities, including exact strengths and trigger text.
The media creation dialog supports searching by name, tags, or description,
changing individual strengths, and reordering selections.

No content filtering, automatic safety negative prompt, or LLM
prompt rewriting is introduced. Generative editing has no mask or pixel-exact
img2img strength control. Krea2 does not produce transparent output.

## Provisioning

Run the playbook's `krea2-provision.py` to verify the configured bundle and link
its weights and custom nodes into the configured runtime. It starts no models
and restarts no services. It also records verified weight hashes in `krea2.json`,
so queued requests and saved generations reject replacements under an unchanged
filename. Existing machine installation facts and weight
verification records remain in that runtime's `runtime.json`.

The previous image HTTP service and launchers are retired. The router's `image`
command runs `scripts/clara-playbook-worker.py` using the installed media Python.
Video retains its own worker. `media.imageTimeoutMs` in `data/runtime.json`
controls execution timeout. `media.imageStores` identifies retained historical
job stores for safe local cleanup when their saved media is explicitly deleted.

`view_image` and images returned by MCP tools pass original pixels directly to
the model for inspection. Reading an image does not copy its file, create an asset
or metadata sidecar, or attach the image to chat. Later inspections read the source
again; no private image cache is created.

`attach_image` deliberately attaches an existing image and can import an unsaved
source. `save_media` deliberately saves a library item. Neither invokes an image
generation pipeline. Exact pixel operations can use an image-processing program
followed by `attach_image`.
