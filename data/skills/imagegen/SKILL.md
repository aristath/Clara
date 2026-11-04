---
name: imagegen
description: Generate or edit images through the configured image playbook. Discover compatible adapters and styles, then combine them with individual strengths.
---

Use `generate_image` with a scene prompt describing subject, pose, clothing,
lighting and framing. The editable `generate-clara-image` playbook supplies saved
appearance through `visual-identity`. Omitted `entities` uses the recipe's subjects;
`entities: []` inserts no identity. Describe appearance only for a deliberate change.

Use `edit_image` with an instruction and one required `input_path` (owned image
asset ID or local path). The source establishes appearance; editing adds no
automatic text identity. Both tools save, attach and display their result.

## Discover and combine adapters

Before choosing adapters or styles, use `run_playbook` with
`playbook_id: "generate-clara-image"` and inputs such as:

```json
{ "operation": "catalog", "query": "ink wash", "tags": ["monochrome"], "kind": "style", "limit": 20 }
```

Filters are optional. `model` selects compatibility; omission uses the image
recipe's default. Use `ids` to retrieve known entries, or `offset` with the
returned `next_offset` to browse more. Read the returned descriptions, tags,
required triggers, default strengths, and compatibility before selecting.
Catalog lookup generates no image and loads no GPU model.

Pass one ordered `adapters` list to `generate_image` or `edit_image`:

```json
{
  "prompt": "A small teapot beside a window",
  "entities": [],
  "adapters": [
    { "id": "retroanime", "strength": 0.4 },
    { "id": "darkbrush", "strength": 0.3 }
  ]
}
```

Multiple styles and content adapters may be combined and explored freely.
Each item has an ID and optional strength; omission uses its catalog strength.
Order is preserved. Omit the entire list for configured defaults; use `[]` to
disable all optional adapters/styles. Strength zero disables that item.
Required `triggers` are appended automatically once. Optional wording,
alternatives, and combination advice are explained in each description; choose
appropriate optional wording for the scene yourself. Tags are discovery metadata.

For Krea2 editing, ReID remains independent of selected styles/content adapters;
`reid_strength` controls likeness. Explicit and NSFW marking remain independent
of adapter selection. Generation settings come from the selected pipeline/model.

The playbook owns its JSON catalog (`adapters.json`), model recipe, controls,
prompt construction, and backend scripts. Core handles durable execution,
permissions, source bytes, storage and delivery. Queued requests and saved media
retain the selected definitions and strengths for recovery and regeneration.

Observe existing background work with `tool_job_status`/`tool_job_wait`, or cancel
with `tool_job_cancel`. Never resubmit an accepted or uncertain generation to poll
it. Successful results are already saved and attached. `view_image` inspects pixels;
`attach_image` attaches an existing file without generating it.
