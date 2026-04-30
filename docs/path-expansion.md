# Path Expansion (`@/` and `~/` Prefixes)

The assistant expands `@/` and `~/` prefixes in path arguments across tools, shell commands, and workflow steps. This lets agents and workflows refer to files using relative paths that resolve to the user's data directory or home directory.

## How It Works

Two prefix patterns are recognized:

| Prefix | Resolves To | Default Value |
|---|---|---|
| `@/` | Workspace directory | `~/.assistant` (configurable via `workspace` setting) |
| `~/` | Home directory | `homedir()` from `node:os` |

Expansion is **global per string** — `@/` can appear anywhere in a path, not just at the start. For example, `find @/raw -name '*.md'` works inside a shell command.

## Where Expansion Applies

### Builtin Tools

All builtin tools that accept path arguments support `@/` and `~/`:

- `read_file` — `path` argument
- `write_file` — `path` argument
- `list_directory` — `path` argument
- `run_shell` — `command` and `cwd` arguments

The expansion is applied **after** JSON parsing of tool call arguments, recursively across all string values in the argument object.

### Workflow Shell Steps

The `shell` step type expands `@/` and `~/` in both `command` and `cwd` config fields, after template substitution.

### System Prompts

The chat and workflow executors inject a workspace note into the system prompt:

```
Your workspace is ~/.assistant. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.
```

## Configuration

The workspace directory is configurable via the `workspace` field in `settings.json`:

```json
{
  "workspace": "/custom/workspace"
}
```

When set, `@/` resolves to `/custom/workspace/` instead of `~/.assistant/`.

## Implementation

Path expansion is handled by `src/lib/server/workspace.ts`:

- `expandPath(s, workspace)` — replaces `@/` → `{workspace}/` and `~/` → `{homedir}/` in a single string
- `expandPaths(value, workspace)` — recursively applies `expandPath` to every string inside a value (walks arrays and plain objects)

Tool call arguments are processed through `expandPaths` before being passed to the tool executor.

## Examples

```
@/raw/notes.md        →  /home/user/.assistant/raw/notes.md
~/Documents/file.txt  →  /home/user/Documents/file.txt
@/agents/researcher.md → /home/user/.assistant/agents/researcher.md
```
