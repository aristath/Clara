# Path Expansion (`@/` and `~/` Prefixes)

The assistant expands `@/` and `~/` prefixes in path arguments across tools, shell commands, and task steps. This lets agents and tasks refer to files using paths that resolve to the active user's workspace or the host home directory.

## How It Works

Two prefix patterns are recognized:

| Prefix | Resolves To | Default Value |
|---|---|---|
| `@/` | Active user's workspace directory | `~/.assistant/users/<user-id>` (configurable via the user's `workspace` setting) |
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

### Task Shell Steps

Shell tasks expand `@/` and `~/` in both `command` and `cwd` config fields before template substitution. Shell commands also receive `ASSISTANT_USER_ID` and `ASSISTANT_APP_ROOT` in their environment. `ASSISTANT_APP_ROOT` is resolved from the app install root and can be overridden with the environment variable of the same name; use it for app-owned scripts rather than pointing `@/` at the shared app directory.

### System Prompts

The chat and task executors inject a workspace note into the system prompt:

```
Your workspace is ~/.assistant/users/user-1. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.
```

## Configuration

The workspace directory is configurable via the user-preference `workspace` field:

```json
{
  "workspace": "/custom/workspace"
}
```

When set, `@/` resolves to `/custom/workspace/` instead of the active user's default workspace.

The old shared workspace value `~/.assistant` is treated as a legacy default and normalized to the active user's workspace. Use an explicit different path when a custom workspace is intentional.

## Implementation

Path expansion is handled by `src/lib/server/core/workspace.ts`:

- `expandPath(s, workspace)` — replaces `@/` → `{workspace}/` and `~/` → `{homedir}/` in a single string
- `expandPaths(value, workspace)` — recursively applies `expandPath` to every string inside a value (walks arrays and plain objects)

Tool call arguments are processed through `expandPaths` before being passed to the tool executor.

## Examples

```
@/raw/notes.md        →  /home/user/.assistant/users/user-1/raw/notes.md
~/Documents/file.txt  →  /home/user/Documents/file.txt
@/identity/SOUL.md    →  /home/user/.assistant/users/user-1/identity/SOUL.md
```
