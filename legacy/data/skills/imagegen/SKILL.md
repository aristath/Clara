---
name: imagegen
description: Generate or edit images. Choose presets from context and describe what you want to show.
---

Call `generate_image` with `prompt`, optional `presets: [{id: "chosen-id"}]`
and optional `orientation` (`landscape`, `portrait` or `square`). Combine style,
content and scene presets as needed. Strengths have defaults; keywords are automatic.

Describe the subject, pose, clothing, lighting, framing and any appearance details
you want. For edits, call `edit_image` with `instruction` and `input_path` (image
asset ID or local path). The source establishes appearance. Results attach automatically.

Omit `presets` for configured defaults; `[]` disables optional presets.
Wait for accepted work with `tool_job_status`/`tool_job_wait`.
Never resubmit accepted or uncertain work to poll it.
