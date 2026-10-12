# Comic strip generation

`generate_comic_strip` accepts a complete story recipe and creates its media as
children of one durable background job. It saves a JSON manifest in the current
user's media library. The player, transitions, speech bubbles and assembled movie
export are separate work; this pipeline creates the assets and their ordered
sequence only. Captions stay text metadata outside the generated artwork.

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
      "include_audio": true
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
is timing metadata for the future player, not a rendered movie. Narration never
silently disables requested animation sound.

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
