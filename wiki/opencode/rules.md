# Rules

Custom instructions for OpenCode, primarily via `AGENTS.md` files. Similar to Cursor's rules.

## Initialize

Run `/init` in the TUI to create or update `AGENTS.md`. It scans important files, may ask targeted questions, and creates concise project-specific guidance covering:

- Build, lint, and test commands
- Command order and focused verification steps
- Architecture and repo structure
- Project-specific conventions and operational gotchas
- References to existing instruction sources (Cursor, Copilot rules)

If `AGENTS.md` already exists, `/init` improves it in place.

## Example

```markdown
# SST v3 Monorepo Project
This is an SST v3 monorepo with TypeScript. The project uses bun workspaces.

## Project Structure
- `packages/` - Contains all workspace packages (functions, core, web, etc.)
- `infra/` - Infrastructure definitions split by service

## Code Standards
- Use TypeScript with strict mode enabled
- Shared code goes in `packages/core/`
```

## Types

### Project Rules

Place `AGENTS.md` in project root. Applies only in that directory and subdirectories.

### Global Rules

`~/.config/opencode/AGENTS.md` — applied across all sessions. Not committed to Git.

### Claude Code Compatibility

For migration from Claude Code, OpenCode supports:

| File | Purpose |
|------|---------|
| `CLAUDE.md` (project root) | Fallback if no `AGENTS.md` exists |
| `~/.claude/CLAUDE.md` | Fallback if no global `AGENTS.md` exists |
| `~/.claude/skills/` | Skills directory |

Disable with environment variables:

```bash
export OPENCODE_DISABLE_CLAUDE_CODE=1        # Disable all .claude support
export OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1 # Disable only ~/.claude/CLAUDE.md
export OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1 # Disable only .claude/skills
```

## Precedence

1. Local files traversing up from current directory (`AGENTS.md`, `CLAUDE.md`)
2. Global file at `~/.config/opencode/AGENTS.md`
3. Claude Code file at `~/.claude/CLAUDE.md` (unless disabled)

First matching file wins in each category. `AGENTS.md` takes precedence over `CLAUDE.md`.

## Custom Instructions

Specify additional instruction files in `opencode.json`:

```json
{ "instructions": ["CONTRIBUTING.md", "docs/guidelines.md", ".cursor/rules/*.md"] }
```

Remote URLs supported (5s timeout):

```json
{ "instructions": ["https://raw.githubusercontent.com/my-org/shared-rules/main/style.md"] }
```

All instruction files are combined with `AGENTS.md` files.

## Referencing External Files

### Via opencode.json (recommended)

```json
{ "instructions": ["docs/development-standards.md", "test/testing-guidelines.md", "packages/*/AGENTS.md"] }
```

### Manual Instructions in AGENTS.md

```markdown
# TypeScript Project Rules

## External File Loading
CRITICAL: When you encounter a file reference (e.g., @rules/general.md), use your Read tool to load it on a need-to-know basis.

## Development Guidelines
For TypeScript code style: @docs/typescript-guidelines.md
For React component architecture: @docs/react-patterns.md
```

For monorepos, `opencode.json` with glob patterns is more maintainable.
