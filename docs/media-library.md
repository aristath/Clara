# Media library

Open **More → Media library** (`/app/media`) to browse saved images, audio,
video, documents, and other files. The previous `/app/artifacts` address redirects
to the library. Search filenames, descriptions, person names, or arbitrary tags, filter by type or origin, and browse pages
without the old recent-assets limit. Each file has preview, download, copy-link,
edit-details, and delete actions.

The primary profile also sees Clara's generated creative outputs, labelled
**Clara · subconscious**. Images, edited images, animation/video, generated audio,
and assembled movies remain owned by Clara's private profile; the library reads them
without copying or moving them. The primary profile can preview, download, rename,
edit descriptions, people and tags, change NSFW markers, and delete these shared outputs.
Edits apply to Clara's original asset. Deletion removes the actual saved files through
the same cleanup process as other media, including exclusively owned derivatives
and backend files. Other profiles do not gain this access.
Uploaded references, inspected/attached images, documents, voice-clone inputs,
private conversations, and arbitrary internal files are not shared through this view.
Existing generated assets with generator provenance appear automatically too.

Open a file's preview to read **Clara's prompt**, when one was saved. This is the
original creative prompt. When identity, style, or other generation processing
expanded it, **Prompt sent to generator** reveals the submitted version separately.
Image previews also show recorded adapter names, IDs and strengths. These come
from the saved generation, so later catalog edits do not change them. Disabled
adapters are omitted; images without saved adapter information say so.
Legacy files without saved prompt metadata have no prompt section. The modal's
`GET /api/media/:id?meta=1` response contains nullable `requestedPrompt`,
`generationPrompt` and `adapters`. Shared media responses do not expose private
session IDs, job IDs, or unrelated generation context.

Select files with the checkboxes, or use **Select this page**, then **Delete selected**.
Selections remain when changing pages and clear when changing filters. Confirm the
selected filenames before deletion. Successful deletions remain applied if another
file fails; failed items stay selected for retry. An already-removed file counts as
complete. Existing per-file deletion and its cleanup rules apply to each selection.

**Upload files** accepts multiple images, audio, videos, documents, and other files
in one selection. The library shows progress, refreshes after the batch, and reports
any failed filenames while keeping successful uploads. The picker can be used again
to upload the same filenames.

Images, audio, and video have native previews. Text, JSON, XML, and HTML are shown
as escaped text, limited to the first 64 KiB; download retrieves the full file.
Other formats can be downloaded for their associated application. Media previews
do not start model inference or change Clara's server-side speech playback.

## Create images and videos

Choose **Create media**, select Image or Video, then choose a model and enter a
prompt. The dialog uses the same image/video tools, editable recipe defaults and
shared generation queue as Clara. Available image models are Krea, Krea Lusty and
Qwen Image 2.1; video models are WAN Remix and MiniMax H3.

Add saved visual identities under **People**. Image generation uses text inputs
only. For videos, select library files or upload them under **Reference files**.
Image cards offer **Create video from this image**. WAN requires a starting image
and supports an optional ending image;
MiniMax supports image, video and audio references. Each model's reference limits
and supported controls are reflected in the dialog. **Generation options** contains
sampling, quality and other model-specific settings. Sensitive-content marking is
independent of generation settings and follows reference files by default.

The dialog fills the screen on phones and keeps its action buttons visible while
scrolling. After submission you can close it, browse elsewhere, or reload the page:
**Creations** shows pending job progress and cancellation. Connected clients
receive a transient completion or failure notice; finished rows disappear and the
library refreshes. Completion notices are not retained as server-side job history.
The generated assets provide links to the
finished outputs. Successful outputs enter your normal library with generation
provenance. Creating media here does not create a chat or trigger a Clara reply.

Jobs use the existing durable tool-job system only while unfinished. Completed
records are deleted after handoff; the media metadata owns prompt, settings and
provenance. Submission retries after success resolve the existing output by its
invocation ID and request fingerprint in that metadata, without a job receipt.
Jobs use the existing resource scheduling. Repeating a submission after an
uncertain network response reuses its request ID. Interrupted jobs retain that
system's recovery rules; an unknown image outcome is shown explicitly rather than
silently generating a duplicate.

## Regenerate with a new seed

Generated images and videos with complete saved settings offer **Regenerate with
new seed** on their card and in the preview. This queues a new asset using the
saved model, prompt, identity/style settings, dimensions and sampling controls,
with a fresh random seed. Image edits reuse their one original source through
`edit_image`; videos retain their frame/reference inputs. It does not replace the original or
create a chat. Follow progress, cancel, and open the new result under **Creations**.
A retry after an uncertain response reuses the same request ID.

Clara's shared generated outputs can also be regenerated into your own library;
their original ownership and private session/job context stay unchanged.
Uploaded files, video preview thumbnails and older files without sufficient settings
do not offer regeneration. Missing reference files
cause a visible generation failure rather than silently generating without them.

`POST /api/media/:id/regenerate` accepts `{ "requestId": "<UUID>" }` and returns
a durable creation receipt with HTTP 202. The server reads saved generation inputs
from an asset visible to the current user; clients cannot replace them through this endpoint.

## Descriptions, people and tags

Use **Edit details** on a file to edit its filename, free-text description, and
person or character names, and arbitrary tags. Click an existing tag to edit it, or remove it with its × button. Press Enter to add a tag; saving also includes any tag still being typed. The preview shows saved
descriptions and tags. All three fields are searchable and apply to every media type,
including older uploads and breathing presets. Items without saved labels use an
empty description, no people names, and no tags; existing edited metadata is kept.

Clara can inspect an image with `view_image` and then save its interpretation with
`media_update(id, description?, people?, tags?)`. This does not automatically run vision
on uploads. Descriptions are separate from original generation prompts; editing
metadata preserves file contents, IDs, links, and provenance. Person tags are
names, not face coordinates or links to user accounts. `tags` is a separate list
of arbitrary labels, such as `identity-seed`, `garden`, or `portrait`.

## Saved outputs

Image generation/editing and speech generation already register their
outputs in the originating user's asset catalog. Voice-clone prompt files are
included too. The library also reads that user's breathing presets directly,
without duplicating their audio.

Viewing or attaching an image already in the user's library reuses its asset ID.
Local copies and data URLs are matched by exact SHA-256; unavailable stored files
are skipped. New external images are imported only when no usable owned match
exists. Reuse preserves the original filename, editable metadata and creation
provenance; an attachment's display filename/caption stays in that chat message.
The **Tool outputs** filter includes generated media and imported/published tool
outputs. Its API value remains `source=generated`. The **tool output** badge does
not claim that every file registered by a tool was produced by an image generator.

`save_media(path, filename?)` publishes any other local output, including files
produced by scripts or external generators. It copies a regular file into the asset store and returns its asset ID, filename, MIME type, size,
and stable URL. The structured fields are `data.id`, `data.filename`,
`data.mimeType`, `data.sizeBytes`, and `data.url` (not `data.asset_id`).
The original stays in place. File type comes from the source
extension, independently of its optional display filename. Native calls wait for
the returned ID and URL. It is inherited by worker agents like other
built-in capabilities.

The library indexes published outputs and breathing presets, rather than treating
the entire workspace, model installations, or runtime caches as generated media.
Workspace files remain available through Clara Files.

## Media tools

- `media_list(search?, tags?, people?, keywords?, fields?, kind?, source?, limit?, offset?)`
  lists the current user's library, newest first. `kind` is `all` (default),
  `image`, `audio`, `video`, or `other`; `source` is `all` (default), `generated`,
  or `uploaded`. `search` matches library text. `tags` and `people` are arrays
  of exact labels, matched case-insensitively with Unicode normalization. Every
  requested tag and person must be present. These filters combine with each other
  and search/type/source filters using AND; omitted or empty arrays add no filter.
  With `keywords`, results rank by distinct matching tags, highest count first,
  and zero-match items are excluded. Repeated keywords or stored tags count once;
  ties use newest-first order, then ID. These are preferred tags, while `tags`
  and `people` remain required filters. Limit defaults to 10 with keywords and
  48 without; accepts 1–100. Returns `{items, total, next_offset}`.
  By default each item contains only `id` and `filename`; ranked results also
  include `matched_keywords` and `match_count`. `next_offset` is `null`
  on the last page. The web library retains its full display metadata.
- `media_get(id, fields?, include_generation?)` gets one visible item. Defaults to
  `id`, `filename`, `description`, `people`, `tags`, absolute local `path`,
  playback/download `url`, and known dimensions. `include_generation=true` adds
  `datetime`, `tool`, `prompt`, `job_id`, `session_id`, and `generation_parameters`
  to that default result. A missing or inaccessible ID returns `ok: false`.
  The primary profile can read Clara's shared creative outputs too; their private
  session/job references and unrelated parameters remain unavailable. Editing
  still requires ownership.
- `view_video(asset_id)` loads an owned video or GIF into Clara's native video
  input for visual inspection. It needs no filesystem tools and does not generate
  media. Generated videos are also supplied to vision when their tool result is read.
- `media_extract_frames(id, frames?)` saves actual video frames as reusable PNGs.
  `id` is an accessible video/animation asset ID, not a path or URL. Omit `frames`
  to get `["first", "last"]`, or select any distinct positions from `first`,
  `middle`, and `last`. Each result in `data.frames` has `frame`, `asset_id`,
  `url`, `path`, dimensions, and `nsfw`. The images are also attached to the
  result; inspect one with `view_image({"asset_id":"FRAME_ID"})`, or pass its
  ID to `edit_image` as its source or to a video generator as a frame/reference. Extraction runs on the CPU,
  retains the source's NSFW marking, and reuses saved frames on repeat calls.
  It neither regenerates the video nor loads a model. For both ends, use
  `media_extract_frames({"id":"VIDEO_ID"})`; for only the ending image, use
  `media_extract_frames({"id":"VIDEO_ID","frames":["last"]})`.
- `media_stitch_videos(ids, include_audio?, filename?)` joins at least two existing
  clips in the given order into one saved MP4. Repeated IDs repeat a clip. The
  first clip determines dimensions and frame rate; other clips fit without
  stretching, with black padding when needed. Audio is kept by default, with
  silence for clips without it; `include_audio:false` makes the movie silent.
  Audio is trimmed/padded to each clip's video duration. Source clips stay intact.
  The result includes `asset_id`, `url`, `path`, `duration_seconds`, dimensions,
  and inherited `nsfw`. Repeating the same request reuses the saved movie.
  Processing uses the CPU and no model. Example:
  `media_stitch_videos({"ids":["CLIP_1","CLIP_2"],"filename":"garden-walk.mp4"})`.

For a short movie, generate the opening image and animate it with `generate_video`.
Extract that clip's `last` frame and supply its returned `asset_id` as
`start_frame` in the next `generate_video` call (WAN supports this). Repeat for further
shots, then pass their video asset IDs to `media_stitch_videos` in playback
order. Supply each next clip's motion and scene description yourself; extraction
and stitching do not invent new events or add transitions. MiniMax reference-video
conditioning is different from WAN's exact starting-frame conditioning.

- `media_list` and `media_get` accept `fields`: a nonempty array of exactly the fields to return,
  such as `["id", "description"]` or `["id", "filename", "people", "tags"]`.
  Use `["all"]` alone for everything. Available fields are `id`, `filename`,
  `description`, `people`, `tags`, `path`, `url`, `width`, `height`, `mimeType`,
  `sizeBytes`, `source`, `createdAt`, `datetime`, `sha256`, `tool`, `prompt`,
  `job_id`, `backend_job_id`, `session_id`, and `generation_parameters`.
  Ranked `media_list` queries also accept `matched_keywords` and `match_count`
  in `fields`; `["all"]` includes them when ranking. Explicit selection overrides `include_generation`; generation fields load
  provenance automatically. Unavailable requested values are `null`. File contents
  are not read and no generation starts. Missing physical files can retain catalog entries.

- `get_available_assets_tags(existing_tag)` returns `{tags: [...]}`: the distinct,
  normalized, sorted tag vocabulary on owned items bearing that exact tag,
  including saved breathing presets. It includes the scope tag and returns an
  empty array if no items match.

For example, discover labels with
`get_available_assets_tags({existing_tag: "identity-seed"})`, then request
`media_list({tags: ["identity-seed"], people: ["Clara"], keywords:
["three-quarters", "calm", "underwear"], fields: ["id", "description", "match_count"]})`.
This returns at most ten matching candidates, strongest first, with only the
requested metadata. Inspect shortlisted images before choosing a reference.
Descriptive identity tags describe visible viewpoint, expression, posture,
clothing, hairstyle and activity; they do not prescribe uses.

- `media_update(id, description?, people?, tags?)` replaces the supplied metadata fields.
  Omitted fields are preserved; `description=""`, `people=[]`, or `tags=[]` clears the corresponding field.
  Person names and tags are trimmed and exact duplicates removed. At least one field is required.

### Safe read/edit workflow for Clara

Discover the media tools with `tools_list({"group":"media"})` when needed. Request the fields you
actually need; an ordinary `media_list` result contains no descriptions by default.
The tool response wraps its payload in `data`: read `data.items`, `data.total`,
and `data.next_offset`. Continue with the same filters and the returned offset
when you need a complete catalog; one page is not the whole library.

Inspect pixels with `view_image({"asset_id":"owned-image-id"})` before writing
visual descriptions or tags. Read the current arrays before adding labels,
because `media_update` replaces the supplied array rather than appending to it:

```json
{ "id": "owned-image-id", "fields": ["id", "description", "people", "tags"] }
```

The JSON above is a `media_get` call. Then call `media_update` with the ID and
the complete intended values, for example:

```json
{
  "id": "owned-image-id",
  "description": "Sunlit dining area with a wooden table and two chairs.",
  "people": ["house"],
  "tags": ["identity-seed", "table", "chairs", "window"]
}
```

Preserve existing useful names/tags when merging your additions. `media_update`
does not rename files or change image bytes. Use the library's rename action or
its documented PATCH API for filenames; moving/renaming the physical asset file
with shell commands breaks its stored location. Generating or publishing media
does not automatically add identity-reference tags or entity-registry entries.

The image and video generation playbooks use shared editable text identity.
They do not automatically select identity or home images. The explicit
`identity-seeds` and `generation-references` playbooks can still select owned
images carrying both `identity-seed` and a configured person label, including
`house` for environment references. See [explicit reference selectors](generation-playbooks.md#explicit-reference-selectors).

These tools default to `wait` and follow normal capability discovery and tool
permissions. Presets use `breathing:<cache-filename>` IDs.

New image generation/edits, speech (including batches), videos/previews,
manifests, and breathing presets retain generation provenance in the user's
storage. `job_id` identifies the Clara tool job; `backend_job_id` identifies the
image/video service job when available. Speech uses its text as `prompt` and
retains voice instructions in `generation_parameters`. Comic manifests retain
their scene recipe there. Video metadata uses the backend's saved effective
prompt and settings when present, falling back to tool arguments for older
outputs. `save_media` and `attach_image` retain publication details without
inventing a generation prompt. Renaming and cached breathing playback preserve
the original provenance. Older media whose provenance was never stored remains
browsable, with unknown fields set to `null`.

## Rename and delete

Renaming changes the display/download filename. Asset IDs, URLs, bytes, and
breathing cache identities stay stable, preserving existing chat links and
default-preset selections. A renamed preset's label also appears in Settings.

Deletion requires confirmation in the web view and removes the file and its
catalog entry. Existing links then return 404. Conversations containing a deleted
image remain usable: model input reports that the attachment is unavailable.
Deleting a breathing preset removes its WAV and metadata, clears it if selected
as the user's default, and stops it if it is playing. A deleted active variation
falls back to the remaining default. Preset mutations and generation share an
admission guard. All library operations use the authenticated user's storage.
Library labels are stored separately from breathing generator provenance; even
incomplete preset files can be browsed, renamed, and deleted.

## Metadata storage

Ordinary assets use one authoritative `users/<user-id>/assets/<asset-id>.meta.json`
sidecar alongside the unchanged media file. Display filenames, editable descriptions,
people/tags, file facts and complete generation provenance live together. URLs and
absolute paths are derived. Renaming changes only metadata. Search uses a rebuildable
per-user in-memory catalogue; filesystem notifications and periodic reconciliation
pick up external sidecar edits. Ordinary asset operations read the sidecar records.

Private atomic writes update each canonical sidecar. Damaged metadata is isolated
per item and excluded until explicitly repaired. Missing media bytes do not remove catalog entries. Breathing
presets keep their existing metadata and stable IDs.

See [migration and recovery](media-metadata.md) before deploying this storage change.

## API

- `GET /api/media?search=&kind=all&source=all&limit=48&offset=0` returns
  `{items, total, sizeBytes}` for the selected filters. `kind` accepts `all`,
  `image`, `audio`, `video`, or `other`; `source` accepts `all`, `generated`, or
  `uploaded`. Optional repeated `tags` and `people` query parameters use the same
  exact-label AND matching as the tool, e.g. `?tags=identity-seed&people=Clara`.
  Repeat the parameter for multiple labels. Optional repeated `keywords`
  parameters apply the same ranked tag matching. Limit defaults to 10 for ranked
  queries and 48 otherwise; accepts 1–200. Offsets allow later pages.
- `GET /api/media/:id` serves a file. `?meta=1` returns metadata, `?preview=1`
  returns bounded text `{text, truncated}`, and `?download=1` downloads it.
- `PATCH /api/media/:id` accepts any of `{filename?, description?, people?, tags?}` (at least one field) and returns updated metadata.
- `DELETE /api/media/:id` returns `{ok:true}` after deletion.

- `GET /api/media-generations?catalog=1` returns supported models, live availability,
  recipe defaults, controls, styles and saved identity names.
- `POST /api/media-generations` accepts `{requestId, kind, model, prompt, parameters,
identities?, references?, nsfw?}` and returns a durable job receipt with HTTP 202.
  References are owned asset IDs, never client-supplied filesystem paths.
- `GET /api/media-generations` lists your pending library creations; `GET` or `DELETE`
  `/api/media-generations/:id` reads or cancels one. After successful completion,
  reads can resolve the output from media metadata. Cancelled or failed jobs have
  no retained history row. Chat jobs and other profiles'
  jobs are excluded.

Ordinary assets keep their `/api/assets/:id` links. Breathing preset IDs are
`breathing:<cache-filename>` and must be URL-encoded. Both media and asset file
responses stream from disk, support single byte ranges for audio/video seeking,
and send private, non-cacheable responses so stale browser caches do not mask
deletion. Active HTML and SVG documents are served as downloads when opened
directly; text previews render them without execution.

Storage and catalogue operations use the [Go media package](../packages/media/README.md);
Core retains generation jobs, playback and HTTP/UI integration.

Implementation: [library](../src/lib/server/chat/media-library.ts),
[asset storage](../src/lib/server/chat/assets.ts),
[streaming](../src/lib/server/chat/media-response.ts),
[web view](../apps/clara-web/src/routes/MediaLibrary.tsx), and
[media tools](../src/lib/server/tools/media.ts).

## NSFW classification

Images and videos can carry a separate boolean `nsfw` marker. It is independent
of ordinary tags and generator settings. Missing markers on older assets read as
false; no old asset is automatically classified or regenerated.

Use the **NSFW** switch in a preview (saved immediately) or **Edit details**
(saved with the form). Library cards omit filenames and NSFW badges; filenames remain available in
previews, edit forms and accessible control labels. The library offers **All
content / Non-NSFW / NSFW** filtering. NSFW library images have a strong blur. Opening an NSFW preview keeps it concealed
until **Reveal** is clicked; video playback is not mounted before reveal. Downloads
are disabled on NSFW library cards and enabled in the modal only after reveal.
Closing the modal resets the reveal choice. The primary profile can also classify
Clara's shared subconscious creative outputs, alongside its other media-management actions.

Clara can create marked outputs using `generate_image` or `edit_image` with
`nsfw: true`, or
`generate_video` with `nsfw: true`. Native image, editing and video tools
accept the same boolean, as do the image/video playbooks. Use true for intimate
or sexually explicit media. This records her classification; it does not enable
adapters or alter the generation prompt. Krea always loads Realism Engine and
Penetration Control v4 before its selected style, independently of both `explicit`
and `nsfw`.

Omitting nsfw inherits a marked source when editing or animating saved media;
otherwise it defaults to false. Pass false to deliberately override inheritance.
Generated video previews carry the video's marker too. Clara can correct an
existing asset with `media_update({"id":"ASSET_ID","nsfw":true})` (or false),
and filter with `media_list({"nsfw":true,"fields":["id","filename","nsfw"]})`.
Omitted metadata fields are preserved. `media_get` and media lists can return
`nsfw` as a selected field. Read the result before claiming a change succeeded.

## Deletion and orphan cleanup

Deleting owned media removes its bytes and canonical metadata. It also
removes exclusively owned derivatives: video previews and generated scene
or narration assets. Independently referenced or reused media remains owned by
its other users. Existing videos are recognised without
requiring regeneration. Pending work prevents deleting an input it still uses.

The final owner of a generated output also releases its backend job directory,
render frames, copied reference inputs, thumbnail, reports and settings through
that backend's terminal-job deletion endpoint. These endpoints reject active jobs
and never accept caller-supplied filesystem paths. Shared backend outputs remain
until their last media owner is removed.

A pending intent in `assets/.deletions/` makes partial cleanup retryable across a
Core restart. Core retries these intents automatically and removes each intent
when cleanup finishes; no completed deletion history is retained.

For an existing-storage audit, `scripts/audit-media-orphans.py --manifest PATH`
creates an exact inventory of unowned files in Clara's media and render stores.
`--apply` rechecks ownership, references, file identities and open handles before
removing the listed files. Stop Core and the image/video gateways during the
apply step. The audit preserves library-owned media, pending work, referenced
unindexed files, recovery metadata and outputs whose ownership is ambiguous.
Model weights, application source and unrelated directories are outside its scope.
