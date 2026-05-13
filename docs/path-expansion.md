# Path Expansion (`@/` and `~/` Prefixes)

The assistant expands `@/` and `~/` prefixes in path arguments across tools, shell commands, and task steps. This lets agents and tasks refer to files using paths that resolve to the active user's workspace or the host home directory.

## How It Works

Two prefix patterns are recognized:

| Prefix | Resolves To | Default Value |
|---|---|---|
| `@/` | Active user's workspace directory | `~/.clara/users/<user-id>` (configurable via the user's `workspace` setting) |

Shell tasks expand `@/` and `~/` in both `command` and `cwd` config fields before template substitution. Shell commands also receive `CLARA_USER_ID` and `CLARA_APP_ROOT` in their environment. `CLARA_APP_ROOT` is resolved from the app install root and can be overridden with the environment variable of the same name; use it for app-owned scripts rather than pointing `@/` at the shared app directory.

Your workspace is ~/.clara/users/user-1. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.

@/raw/notes.md        →  /home/user/.clara/users/user-1/raw/notes.md

@/identity/SOUL.md    →  /home/user/.clara/users/user-1/identity/SOUL.md
```
