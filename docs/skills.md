# Skills

Skills are Markdown files that provide specialized instructions to the LLM. They're loaded on-demand via the `load_skill` tool, which injects the skill's content into the conversation.

## Skill Directory Structure

Skills live in directories under `data/skills/<name>/SKILL.md` (core) or `~/.clara/skills/<name>/SKILL.md` (overlay).

1. Check overlay: `~/.clara/skills/<name>/SKILL.md`

- Overlay skills at `~/.clara/skills/<name>/SKILL.md` replace core skills
- New skills and UI edits to core skills are saved in the overlay
- Core skills that aren't overridden remain available
