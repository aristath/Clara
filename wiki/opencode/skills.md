# Skills

Agent skills are reusable `SKILL.md` definitions loaded on-demand via the `skill` tool.

## File Locations

OpenCode searches these locations (project-local walks up to git worktree):

| Scope | Path |
|-------|------|
| Project | `.opencode/skills/<name>/SKILL.md` |
| Global | `~/.config/opencode/skills/<name>/SKILL.md` |
| Project (Claude-compatible) | `.claude/skills/<name>/SKILL.md` |
| Global (Claude-compatible) | `~/.claude/skills/<name>/SKILL.md` |
| Project (agent-compatible) | `.agents/skills/<name>/SKILL.md` |
| Global (agent-compatible) | `~/.agents/skills/<name>/SKILL.md` |

## SKILL.md Format

Must start with YAML frontmatter:

```markdown
---
name: git-release
description: Create consistent releases and changelogs
license: MIT
compatibility: opencode
metadata:
  audience: maintainers
  workflow: github
---

## What I do
- Draft release notes from merged PRs
- Propose a version bump
- Provide a copy-pasteable `gh release create` command

## When to use me
Use this when you are preparing a tagged release.
```

### Frontmatter Fields

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Skill name (1–64 chars, lowercase alphanumeric with single hyphens, must match directory name) |
| `description` | Yes | 1–1024 characters, specific enough for agent to choose correctly |
| `license` | No | License string |
| `compatibility` | No | Compatibility identifier |
| `metadata` | No | String-to-string map |

Unknown frontmatter fields are ignored.

### Name Validation

Regex: `^[a-z0-9]+(-[a-z0-9]+)*$`

- No leading/trailing hyphens
- No consecutive hyphens
- Must match directory name

## Agent Discovery

Skills appear in the `skill` tool description:

```xml
<available_skills>
  <skill>
    <name>git-release</name>
    <description>Create consistent releases and changelogs</description>
  </skill>
</available_skills>
```

Agent loads a skill by calling: `skill({ name: "git-release" })`

## Permissions

### Global

```json
{
  "permission": {
    "skill": {
      "*": "allow",
      "pr-review": "allow",
      "internal-*": "deny",
      "experimental-*": "ask"
    }
  }
}
```

| Permission | Behavior |
|------------|----------|
| `allow` | Skill loads immediately |
| `deny` | Skill hidden from agent, access rejected |
| `ask` | User prompted for approval |

Patterns support wildcards: `internal-*` matches `internal-docs`, `internal-tools`, etc.

### Per-Agent

For custom agents (in frontmatter):

```markdown
---
permission:
  skill:
    "documents-*": "allow"
---
```

For built-in agents (in `opencode.json`):

```json
{
  "agent": {
    "plan": {
      "permission": { "skill": { "internal-*": "allow" } }
    }
  }
}
```

## Disabling the Skill Tool

For custom agents:

```markdown
---
tools:
  skill: false
---
```

For built-in agents:

```json
{
  "agent": {
    "plan": { "tools": { "skill": false } }
  }
}
```

When disabled, `<available_skills>` section is omitted entirely.

## Troubleshooting

If a skill doesn't show up:

1. Verify `SKILL.md` is spelled in all caps
2. Check frontmatter includes `name` and `description`
3. Ensure skill names are unique across all locations
4. Check permissions — skills with `deny` are hidden
