# Skills

Skills are specialized Markdown instructions. Core definitions live at
`data/skills/<id>/SKILL.md`; shared overlays at `~/.clara/skills/<id>/SKILL.md`.
An overlay replaces the same core ID. They are shared across profiles, not stored
under individual user directories. The [Go instructions package](../packages/instructions)
owns resolution, editing, disabling, reset and discovery caching through the
[Core instruction handlers](../packages/core/domains/handler.go).

## Format

```markdown
---
name: Example skill
description: When to use this workflow
---

Instructions and concrete completion checks.
```

The runtime exposes enabled skill metadata to its contextual `load_skill` tool.
Loading returns the selected instructions; selecting `skillId` or an agent's
frontmatter skills also supplies instructions through context assembly.
Skills do not independently grant OS/tool permissions.

## Using a skill as Clara

Discover `load_skill` with `tools_list({"group":"context"})` when it is not already exposed. Call it
with the skill's exact **display name**, not its folder ID:

```json
{ "name": "Example skill" }
```

The tool's `name` enum lists the currently enabled display names. Its response is
the instruction text, not a completed workflow or an automatic tool grant. Read
it, then perform the workflow with the tools it calls for. A disabled or missing
skill cannot be loaded. Agent frontmatter and chat `skillId` instead use the
folder ID, for example `example-skill`.

To author a shared skill with filesystem tools, create
`@/skills/example-skill/` first, then write its `SKILL.md` using the format above.
Use a useful display name and a description that says when to select it, followed
by concrete instructions, exact tool arguments where needed, and completion
checks. Inspect any existing overlay before replacing it. Set `disabled: true`
in frontmatter to hide it. Filesystem edits require Advanced Tools and permission;
reading files and listing directories require only tool permission.
wait for file-write jobs before loading a new skill. New files can take up to five seconds to appear in cached lists. UI/API saves
invalidate that cache immediately.

## Editing lifecycle

`GET /api/skills` lists records; POST creates a new overlay. GET/PUT/DELETE on
`/api/skills/[id]` read, save, and delete/disable. UI edits to core skills write an
overlay rather than modifying the bundled file.
Create/save bodies use `name`, `description`, and `content` strings plus optional
`disabled`. POST may include an `id` hint and chooses a unique sanitized ID.
PUT is a full replacement of those fields, not a patch: read the current record
first and send the complete intended content. The API `content` is the body
without frontmatter; raw `SKILL.md` files include the frontmatter.

Deleting a core skill creates a disabled overlay so it does not silently return
through core fallback. Deleting an overlay-only skill removes that directory.
Reset uses `DELETE /api/skills/[id]?reset=1` to remove the overlay and restore
core behavior. Disabled skills do not appear in model skill lists.

The UI includes core/overlay metadata and a core snapshot for review/reset.
IDs are sanitized; names, descriptions and content retain their existing normalization.
Empty descriptions and scalar-looking names such as `42` round-trip as text.
Saves retain pending requests during recoverable storage/worker failures and confirm
flushed file contents before acknowledging success. Recovery does not block Core's
event loop; pending requests are retained in Core memory, not across a Core crash. See [tools](tools.md)
for contextual availability and [path expansion](path-expansion.md) for `@/skills/`.
