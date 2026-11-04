---
name: imagegen
description: Generate or edit images. Find content adapters and styles by tag with image_catalog, then combine selected IDs in the image tool.
---

1. Call `image_catalog()` to see available content/style tags and models.
2. Choose tags, then call e.g. `image_catalog({kind: "style", tags: ["watercolor"]})`.
   Use `kind: "content"` for clothing, poses, expressions or other content.
   Add tags to narrow broad matches. Omit `model` for the default.
3. Read the concise descriptions and select items. Call `generate_image` or
   `edit_image` with `adapters: [{id: "selected-id"}]`. Combine content adapters
   and multiple styles freely. Strengths have defaults; triggers are automatic.

Describe concrete visible details: subject, pose, clothing, lighting and framing.
`generate_image` uses Clara's saved appearance when `entities` is omitted;
`entities: []` uses no saved identity. `edit_image` requires `instruction` and
`input_path` (image asset ID or local path); the source establishes appearance.
Both tools save and attach the result automatically.

Omit `adapters` for configured defaults; `[]` disables optional items. Each item
may override `strength`; zero disables it. Required editing adapters remain
independent. NSFW marking is independent of adapter selection.

Use `tool_job_status`/`tool_job_wait` for accepted background work. Never resubmit
an accepted or uncertain generation to poll it. `view_image` inspects pixels;
`attach_image` attaches an existing file.
