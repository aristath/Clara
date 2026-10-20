# Image and video generation playbooks

Use these playbooks to generate household images and animations from an original
scene prompt. Images use a shared editable text identity; videos retain reference-image selection. Call
`list_playbooks` to discover the effective installed definitions; a user override
can change a bundled contract. The descriptions below describe the bundled
playbooks. For creating or modifying them, read [playbook authoring](playbooks.md).

## Shared text visual identity

`visual-identity` returns `{subject, description, recipe_sha256}` for `inputs.subject`
(default Clara). It reads the exact description from its editable `recipe.json`;
it does not select images or ask an LLM to rewrite the identity. All pipelines
can call this same provider. The image pipeline uses it now; animation continues
using the legacy image selector until its own migration.

Edit `visual-identity/recipe.json` using the existing playbook file editor/tools.
The first edit creates a complete user override, leaving the bundled recipe
intact. Add subjects/aliases there to support further text identities. Each
image saves the descriptions and recipe hash used at generation time.

## Identity images from a prompt

The bundled `identity-seeds` playbook selects owned reference images by their descriptions
and separates candidate catalogs by the media library's person field:

```json
{
  "playbook_id": "identity-seeds",
  "inputs": { "prompt": "Clara writing in a notebook, seated, with a side braid" }
}
```

The blocking `run_playbook` call includes the final JSON array in its result
text, after the run-status wrapper. This selector emits plain JSON text, not a
structured `data.output` array. Inside a parent folder, `runPlaybook()` returns
the selector output text, which the parent parses as JSON.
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
to `house`. The video generation playbook calls this through its reference planner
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

The video parent calls the durable `generation-references` child. The image parent uses `visual-identity` instead. It resolves metadata,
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
exceed ten. The generation planner always supplies `count` (default two), replacing
both registry counts for every requested subject. Therefore changing registry
counts alone does not change generation's reference count; use `inputs.count`.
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

`generate-clara-image` accepts `inputs.prompt`. `entities` defaults to the recipe's
`default_subjects` (initially Clara); `[]` produces a general image without identity
text. Each named subject must have a description in `visual-identity/recipe.json`.
Images no longer select identity or home pictures automatically. `count` is
retired for this image playbook; explicit reference inputs remain available.

`recipe.json` owns `default_model`, `default_style`, style/ReID strengths and
model-specific width, height, steps, guidance, seed, sampler and scheduler defaults.
`styles.json` maps each Krea style to its adapter file, trigger phrase and default strength. Both
are editable through the playbook tools. Omitted model/style arguments use this
recipe; explicit arguments override it. The same recipe supplies defaults to the
raw image tools. There is no second hardcoded default model in Core.

Initially `krea` selects Wild Krea-2 Turbo Q8 at 8 steps/CFG 1; `krea-lusty` selects
Lusty Q8 at 52 steps/CFG 3.5; `qwen-image-2.1` retains the existing UC INT8 model at
25 steps/CFG 1. No style adapter is loaded unless selected (or configured as the
recipe default); `style: "none"` disables it. Styles are Krea-only. A Krea image
reference automatically loads ReID; a selected style is stacked before ReID.

The playbook forwards model, style, style_strength, reid_strength, reference_image,
reference_paths, width, height, steps, guidance, seed, negative_prompt, sampler,
scheduler, transparent_background, filename and alt to the image tool. Krea
supports one explicit reference; Qwen supports ten. `reference_image` accepts an
owned image asset ID or absolute local path. Transparency requires Qwen.

Prompt order is the verbatim identity descriptions, then the verbatim scene,
then the selected style trigger once at the end. The owned PNG and its provenance
retain the exact assembled prompt, identity snapshots, image recipe, selected
model/adapters, strengths, references and effective generation parameters.
`read_playbook_run` returns the saved attachment. Accepted jobs are never repeated
automatically to obtain status.

Source: [image orchestrator](../data/playbooks/generate-clara-image/playbook.js),
[image recipe](../data/playbooks/generate-clara-image/recipe.json),
[style catalog](../data/playbooks/generate-clara-image/styles.json), and
[text identity recipe](../data/playbooks/visual-identity/recipe.json).

## Generate a video of Clara

The retained `generate-clara-video` ID retains its reference-based prompt, entities, count and anime-style
contract, plus existing video controls. It does not yet consume the text identity provider. It sends selected IDs directly to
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
string forms. `include_audio` string values are exactly `"true"` or `"false"`;
the playbook does not accept `yes`/`no` for that input. Existing dimension and
native-frame duration rules are validated
before reference selection. Optional `steps`, `guidance`, `seed`, `negative_prompt`,
`sampler`, `scheduler` and `reference_image_size` still reach the generator.
Sampler/scheduler rules and backend limits remain authoritative;
see [video generation](videos.md).
The bundled video playbook does not forward manually supplied
`reference_image`, `reference_images`, `reference_videos`, `reference_audios`, or
`include_reference_video_audio`: its image references come from the planner.
Use the direct video tool or modify a user override to add those capabilities.

The durable video job retains its GPU reservation while pending. Transient
observation failures keep tracking the original receipt; recovery never resubmits
it. `read_playbook_run` returns the owned playable MP4 attachment, asset ID and
URL, backend job ID, preview asset ID and URL, duration and resolution.

Source: [orchestrator](../data/playbooks/generate-clara-video/playbook.js),
[file helpers](../data/playbooks/generate-clara-video/files.mjs), and
[video defaults](../data/video/clara-visual-profile.json).
