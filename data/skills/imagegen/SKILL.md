---
name: imagegen
description: Generate or edit images directly. Available models, content and styles are already in context; choose suitable IDs and combine them in the image tool.
---

Choose content and styles from the available image catalog in context. Use the
short descriptions and tags to match the scene yourself, then call `generate_image`
with `prompt` and `adapters: [{id: "chosen-id"}]`. Combine content and styles
freely. No discovery or catalog lookup is needed. Strengths have defaults and
required triggers are automatic.

Describe concrete visible subject, pose, clothing, lighting and framing.
Omit `entities` for Clara's saved appearance; `entities: []` uses none.
For edits, call `edit_image` with `instruction` and `input_path` (image asset ID
or local path). The source establishes appearance. Both tools save and attach
results automatically.

Omit `adapters` for configured defaults; `[]` disables optional items. Each item
may override `strength`; zero disables it. Required editing adapters and NSFW
marking remain independent of optional adapter selection.

Wait for accepted background work with `tool_job_status`/`tool_job_wait`.
Never resubmit an accepted or uncertain generation to poll it.
