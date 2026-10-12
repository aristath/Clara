# Comic strip generation

`generate_comic_strip` accepts a complete story recipe and creates its media as
children of one durable background job. It saves a JSON manifest in the current
user's media library. The browser player reads that manifest and plays its assets
in order. Speech bubbles and assembled movie export remain separate work.
Captions stay text metadata outside the generated artwork.

## Recipe

Required fields are `title` and `scenes`. Optional `style`, `setting` and
`characters` provide shared continuity instructions. Each of the 1–32 scenes has
its own stable, unique `id` and `type` (`picture` or `animation`), plus exactly one
of `prompt` to generate media or `asset_id` to reuse an owned matching asset.
The complete recipe is limited to 128 KiB.

```json
{
  "title": "A quiet afternoon",
  "setting": "The Corinth garden, in the dappled shade of an olive tree",
  "scenes": [
    {
      "id": "glass",
      "type": "picture",
      "character": "clara",
      "prompt": "Clara sits on the bench holding a glass of iced water.",
      "caption": "The garden was quiet.",
      "narration": {
        "text": "The garden was quiet.",
        "instructions": "Speak softly, warmly and at a relaxed pace."
      }
    },
    {
      "id": "butterfly",
      "type": "animation",
      "character": "clara",
      "prompt": "A butterfly passes the glass. Clara follows it with her eyes. Sound: soft rustling olive leaves and garden birds.",
      "duration_seconds": 4,
      "include_audio": true,
      "references": [{ "scene_id": "glass", "purpose": "Keep the bench, glass, clothing and garden consistent." }]
    }
  ]
}
```

`character: "clara"` uses a checksum-verified snapshot of Clara's saved reference
and visual profile for both pictures and animations. Her identity, illustration
style and anatomy instructions are automatic. Other characters can be declared
with unique `id`, `description` and an optional owned `reference_asset_id` (PNG,
JPEG or WebP, at most 20 MiB); a scene selects its primary character by ID. Shared
instructions and references encourage continuity but cannot guarantee model
adherence. Existing strip jobs keep their original compiled prompts and reference
assets even if the saved profile later changes.

## References between scenes

A generated scene can supply an ordered `references` array. Each entry selects
exactly one earlier `scene_id` (its visual output) or existing owned `asset_id`,
with an optional `purpose` describing what to preserve or borrow. Self, forward,
unknown and circular scene references are rejected before media generation.
References are optional; scenes do not automatically inherit every earlier output.

Image references work for both pictures and animations. An animation can also
reference an earlier video clip directly. To use a video as an image reference,
select `frame: "first"` or `frame: "last"`; this is required for picture scenes
and optional for animations. The pipeline extracts that frame on the CPU and
saves it as an owned PNG asset. Reference conditioning does not force an exact
opening or closing frame in the generated animation.

For example, a picture following an animation can specify:

```json
{
  "id": "rest",
  "type": "picture",
  "character": "clara",
  "prompt": "Clara settles back onto the bench.",
  "references": [
    { "scene_id": "butterfly", "frame": "last", "purpose": "Continue from this pose and garden composition." },
    { "asset_id": "saved-setting-image", "purpose": "Preserve these lighting and background details." }
  ]
}
```

Clara's saved identity (or the selected character's saved reference) stays first.
The pipeline maps reference purposes to the correct image model `<imageN>` labels
or video model `<Picture N>` / `<Video N>` labels. Image and video labels have
separate numbering. Callers can describe references by scene ID and purpose
without predicting generated asset IDs or manually assigning model labels.

Limits include the automatic character reference: pictures accept ten images;
animations accept nine images, three video clips and twelve files total. Direct
video references must be 2–15 seconds each and at most 15 seconds combined; select
a frame for clips outside those limits. Unsupported or unowned assets and known
reference-count errors are rejected before generation. Video durations and missing
generated outputs are checked when resolving the scene's inputs.

Prompts and reference declarations are planned upfront. Scene assets are resolved
only after earlier outputs are saved and inspected. The resolved job arguments,
reference asset IDs and model labels are then saved in the existing strip record
before the next generation job starts. Restart recovery reuses those inputs and
saved extracted frames; it does not recompile accepted jobs or repeat unknown work.
`comic_strip_get` includes these resolved references, including reusable frame asset IDs.

## Sound and timing

Animation `include_audio` defaults to `true`; `false` requests silent generation.
H3 sound remains inside the individual video. Optional narration is separate
Sohee TTS audio generated with instructions, without automatic playback. It can
also reuse an owned audio asset via `narration.asset_id`. Reused assets do not
accept generation overrides.

Pictures may specify `duration_seconds` from 1–300. Pictures without timing or
narration use manual advance. Generated animations default to four seconds and
accept 1–10 seconds in whole 24 fps frames. Video and narration durations are
measured from the saved files. Scene duration is at least as long as either
track; longer narration therefore holds the picture or final video frame. This
is timing metadata for the browser player, not a rendered movie. Narration never
silently disables requested animation sound.
Animation `include_reference_video_audio` defaults to `true`; set it to `false`
to use video references visually without their soundtracks conditioning generation.
This is independent of `include_audio`, which controls the generated video's sound.

## Execution, inspection and repair

The strip coordinator holds no GPU reservation. Its image, animation and speech
children enter the existing shared GPU queue in order. Child jobs inherit the
parent's user, session and permission profile; their individual attachments and
narration playback are suppressed. Only the strip's final result is delivered.

Use the usual `tool_job_status`, `tool_job_wait` and `tool_job_cancel` for its root
job. `comic_strip_get` takes `strip_id` and returns the recipe, partial scene asset
IDs, child job IDs and statuses, and the final manifest asset ID when complete.
The root tool-job ID is also the strip ID. Cancellation stops its children and
waits for accepted work to reach a terminal state before completing.

Completed assets and compiled task arguments are retained in the per-user
`comic_strips` table and existing tool-job ledger. Restart recovery reconnects to
accepted video jobs and never repeats uncertain image or speech work. A failure
retains all proven outputs. To repair a strip, inspect it and submit a new recipe
using `asset_id`/`narration.asset_id` for completed media, generating only the
missing or explicitly replaced parts. Inspect unknown jobs before deciding to
repeat them.

The manifest has `schema: "clara.comic-strip"`, `version: 1`, `id`, `title`,
ordered `scenes` and the original `recipe`, plus a Clara profile snapshot where
applicable. Scene output includes `asset_id`, optional `narration_asset_id`,
`caption`, resolved `duration_seconds`, `advance` (`manual`, `duration` or
`media_end`), and actual `include_audio` for videos. The JSON MIME type is
`application/vnd.clara.comic-strip+json`; its asset ID is allocated once, so
completion recovery adopts the same saved manifest rather than duplicating it.
Media probing uses `ffprobe` on the runtime PATH; `MEDIA_FFPROBE` can select the
existing qualified executable explicitly.

## Browser playback

Open a comic strip's preview in **Media**, or follow its completed job's **Play**
link (`/app/comic-strip?asset=<manifest-asset-id>`). Playback starts only after
pressing **Play story**. Captions sit below the artwork. Previous/Next, pause and
resume, mute, replay and full screen are available; arrow keys navigate and space
toggles playback when focus is outside a button. Leaving the preview or hiding
the tab stops/pauses playback.

The player uses [Monogatari 2.8.0](https://github.com/Monogatari/Monogatari/releases/tag/v2.8.0)
in a separate same-origin iframe. Its self-contained MIT-licensed browser bundle
is pinned and vendored with its license and checksum. No CDN, service worker or
external player service is needed. The iframe isolates its singleton, custom
element registry, styles and keyboard bindings from Clara's React application.

The adapter validates the manifest and compiles its ordered scenes into
Monogatari `ClaraScene` actions. A custom action coordinates the visual and
narration tracks, instead of treating captions as executable Monogatari script
or HTML. Media URLs are resolved through the current authenticated user's asset
endpoint; the manifest cannot supply arbitrary URLs. Generation recipes and
profile instructions are not interpreted by the player.

Each scene waits for its image/video/narration to load. Pausing freezes both
tracks and the scene clock; buffering one track pauses the other. Automatic
advance waits for both the declared minimum duration and the actual ends of all
media. A short animation holds its final frame until narration finishes. Manual
scenes wait for **Next**. Animation sound and narration can play together; explicit
`include_audio: false` mutes the video's track, and the player mute control affects
both tracks. Missing or unsupported media stops the scene with **Retry scene**
and **Next** available. Asset authorization remains enforced by the server.

Local validation uses real image, H.264/AAC video and WAV files in an isolated
test user, without contacting Clara's inference services:

```sh
npm run web:build
npx vitest run --config vitest.e2e.config.ts src/server/comic-strip-player.e2e.ts
```

Set `CLARA_COMIC_REAL_SAMPLE_DIR` to a local qualification folder containing
`comic-strip.json`, `scene-1-visual.png`, `scene-1-narration.wav` and
`scene-2-visual.mp4` to also verify playback of previously generated Clara media.
The test imports those files into its temporary user; it performs no inference
and does not contact `clara.local`.
