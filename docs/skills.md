# Skills

Skills are specialized Markdown instructions. Core definitions live at
`data/skills/<id>/SKILL.md`; shared overlays at `~/.clara/skills/<id>/SKILL.md`.
An overlay replaces the same core ID. They are shared across profiles, not stored
under individual user directories. [skills.ts](../src/lib/server/instructions/skills.ts)
owns resolution, editing, disabling, and reset.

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

## Editing lifecycle

`GET /api/skills` lists records; POST creates a new overlay. GET/PUT/DELETE on
`/api/skills/[id]` read, save, and delete/disable. UI edits to core skills write an
overlay rather than modifying the bundled file.

Deleting a core skill creates a disabled overlay so it does not silently return
through core fallback. Deleting an overlay-only skill removes that directory.
Reset uses `DELETE /api/skills/[id]?reset=1` to remove the overlay and restore
core behavior. Disabled skills do not appear in model skill lists.

The UI includes core/overlay metadata and a core snapshot for review/reset.
IDs are sanitized and name/description/content validated. See [tools](tools.md)
for contextual availability and [path expansion](path-expansion.md) for `@/skills/`.
