# Comic strip generation

A comic strip is an ordered story manifest played by the existing browser player.
Each scene is one separate image or video. The generator does not draw a whole
comic page into each image and does not assemble an MP4.

## Clara's tools

`generate_comic_strip` takes a plain-language `story`, not a nested rendering recipe.
Copy the user's scene sequence and constraints into that field. Optional fields
are `title`, `style`, `asset_ids`, `reuse_from` and `include_audio`.

```json
{
  "story": "1. Clara walks down a rainy street holding a yellow umbrella. 2. Close-up of her hand opening the alley door; keep the same sleeve and door. 3. A wide view of the nightclub behind it, with no foreground portrait. Use separate anime illustrations and captions. No narration.",
  "title": "A rainy evening"
}
```

`style` describes visual technique, palette or clothing, not all the story events.
`asset_ids` offers owned library media for reuse or reference; explain their roles
in `story`. The worker also reviews reused images. `include_audio` defaults to
true for generated animations; false requests silence and mutes reused video
sound in the story player. Narration is separate and only generated when requested.

`story` is required and limited to 16000 characters; `title` is at most 200,
`style` at most 4000, and `asset_ids` at most 32 owned media IDs. Here `style` is
free text, unlike a named preset in the generation playbooks. Discover the tools
with `tool_search` and pass the example above to `generate_comic_strip`.

The call returns `data.job_id` (also `execution.jobId`). Use that same value as
`strip_id`; there is no second strip ID to create. Do not submit another copy to check progress.
`comic_strip_get({strip_id})` reports phase, current scene, accepted assets, latest
review verdicts and failure reason. `comic_strip_get({strip_id,scene_id})` adds the
scene intent, resolved references and child-job IDs. Results are under `data`:
`status`, `phase`, `current_scene`, `accepted_scenes`, `total_scenes`, `scenes`,
and, after success, `manifest_asset_id`. Use scene IDs returned in `scenes`,
not a numeric scene index. The manifest is a saved media-library asset delivered
by the completed generation job; use the returned owned asset URL in the web
player. `comic_strip_get` inspects state and does not restart work. To cancel,
use `tool_job_cancel` with the parent job ID; to wait, use `tool_job_wait` with
`job_id: strip_id`. See [tool jobs](tool-jobs.md) for exact argument shapes. Reading a failed story is a
successful inspection, not another failed generation job. Saved child results can
be paged with `read_tool_result` without enabling filesystem tools.

## Plan, generate, inspect, accept

The runtime attaches the request to the current conversation goal or creates one.
A focused story-planning subagent builds the scene sequence in a fresh context.
Numbered user sequences must retain their scene count. It chooses reference roles
explicitly: identity when the subject's face is visible, earlier approved scenes
for setting/clothing continuity, and no unrelated portrait for a hand close-up.
Multiple visible characters can have their own identity references.

The compiler gives each media job only its own scene prompt, selected characters,
visual style and labeled references. Future locations and absent characters are
not added to the scene. Images explicitly request one full-frame composition,
without panels, grids, collages or inset portraits. Image references use `<imageN>`;
video references use `<Picture N>` and `<Video N>`. Clara's profile/reference is
snapshotted, with the same identity used during correction attempts.

For each scene, the coordinator:

1. Resolves references to proven earlier outputs or owned assets.
2. Saves exact inputs and submits one media job through the existing resource queue.
3. Checks the stored file and required video sound track.
4. Runs a focused visual-review subagent with the actual candidate pixels and
   relevant identity/continuity references. Video review uses CPU-extracted first,
   middle and last frames; it does not claim to hear audio.
5. Accepts the scene only when the verdict matches the intended event, framing,
   appearance and style. Otherwise it retains the candidate and applies a complete
   corrected prompt, optionally removing harmful references or identity portraits.
6. Generates optional narration, then advances to the next scene.

A scene gets at most three visual generation attempts. A malformed planning or
review response gets one JSON correction, before it can drive generation or
acceptance. Exhausted correction, missing assets and unknown accepted outcomes
stop the story with an inspectable reason. Reused media that fails review is not
silently replaced. The manifest cannot publish until every saved scene has an
accepted verdict for that exact asset ID.

Review checks the visible content. It is not a guarantee that the underlying model
will satisfy every instruction, and sampled video frames are not a full audio or
frame-by-frame motion evaluation. The point is to prevent known bad output from
silently becoming the next reference or the delivered story.

## Storage, recovery and repair

The parent job's file-backed `comic.json` checkpoint saves the original request, plan,
current phase, scene assets, resolved references, attempts and visual verdicts.
Media jobs and the focused planning/review jobs are children in the existing ledger.
No browser storage, new scheduler or additional persistence table is used.
The parent goal context includes the strip ID and phase independently of its
short recent-jobs list. Planning/review contexts contain only relevant task data,
not the parent's entire chat, memories or tool catalogue.

A restart resumes saved planning/review work without regenerating an accepted
image. Only accepted outputs are used by later scenes. Unknown image submissions
are never replayed automatically. The image client retries GPU admission only
when HTTP 409 explicitly confirms **no job was submitted**; lost responses or
accepted-job failures remain distinct from that temporary rejection.

To repair a terminal story, call `generate_comic_strip` with its original `story`
and `reuse_from` set to the old strip ID. The same request restores its saved plan
and approved assets without asking the planner to reinvent them. Unfinished or
unknown source jobs must be inspected before repair. Changing the story provides
a new planning request with previous approved assets available for reuse.

Default generated visuals remain 1024×608. Animations use five steps and accept
1–10 seconds in whole 24-fps frames. Pictures without timing/narration use manual
advance; media/narration durations otherwise determine scene timing. Captions stay
outside the artwork. H3 sound stays in the video; Higgs narration is saved without
automatic playback. Narration does not silently disable requested video sound.
Owned image, video and audio assets remain reusable.

Frame references are saved owned PNGs extracted on the CPU. Images accept up to
ten references; animations accept nine images, three video clips and twelve files
total, including character references. Direct video references must be 2–15 seconds
each and at most 15 seconds combined; an image frame can be used otherwise.

## Playback and local validation

The manifest remains `schema: "clara.comic-strip"`, `version: 1`, with ordered
scene assets, captions, timing and sound choices. It also retains the source
request and visual-review receipts. Existing saved manifests remain playable.
Monogatari 2.8.0 stays pinned and vendored in a same-origin iframe; captions are
text, media URLs use owned asset endpoints, and playback begins only after Play.
Previous/Next, pause, resume, mute, replay and fullscreen are unchanged.

Unit and browser fixtures use local images, videos, SQLite databases and mock
model/generation servers. They do not submit B60 work. Real inference validation
must separately distinguish the vision LLM from the image/video generation GPU.
The old unreviewed rendering coordinator is no longer used for new requests;
legacy records remain inspectable and their media remain reusable.
