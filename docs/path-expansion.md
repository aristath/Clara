# Path Expansion (`@/` and `~/`)

Clara expands path shorthands after tool JSON parsing.

| Shorthand | Resolves to                  |
| --------- | ---------------------------- |
| `@/`      | Clara data root, `~/.clara/` |
| `~/`      | Host home directory          |

`@/` is not the active user's profile workspace. It is always the shared Clara
data root.

Examples:

```text
@/HEARTBEAT.md            -> ~/.clara/HEARTBEAT.md
@/skills/example/SKILL.md -> ~/.clara/skills/example/SKILL.md
```

Shell commands also receive `CLARA_USER_ID`, `CLARA_DATA_DIR`, and
`CLARA_APP_ROOT` in their environment. Use `CLARA_APP_ROOT` for app-owned
scripts such as files under `scripts/`.

## Task working directories

The restored [task runtime](tasks.md) supports `TASK_CWD`, `Task_CWD()`, and
`Task_CWD("other-task")`. The first two require an active task context and resolve
to that task's working directory; the named form resolves another task's directory.
The default is `@/tasks/artifacts/{{task-id}}`. Shell environment references
`$TASK_CWD` and `${TASK_CWD}` retain their normal shell meaning.
