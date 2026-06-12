# Path Expansion (`@/`, `~/`, `TASK_CWD`, and `Task_CWD`)

Clara expands path shorthands after tool JSON parsing and inside task step
configuration.

| Shorthand             | Resolves to                                                |
| --------------------- | ---------------------------------------------------------- |
| `@/`                  | Clara data root, `~/.clara/`                               |
| `~/`                  | Host home directory                                        |
| `TASK_CWD`            | Current task working directory, only during task execution |
| `Task_CWD()`          | Current task working directory, only during task execution |
| `Task_CWD("task-id")` | Canonical working directory for another task id            |

`@/` is not the active user's profile workspace. It is always the shared Clara
data root.

Examples:

```text
@/identity/SOUL.md        -> ~/.clara/identity/SOUL.md
@/skills/example/SKILL.md -> ~/.clara/skills/example/SKILL.md
TASK_CWD/latest.json      -> current task cwd/latest.json
Task_CWD()/latest.json    -> current task cwd/latest.json
Task_CWD("other")/out.md  -> ~/.clara/tasks/artifacts/other/out.md
```

Shell task steps expand `@/` and `~/` before template substitution, then expand
`TASK_CWD` and `Task_CWD(...)` after template substitution. `TASK_CWD` and
`Task_CWD()` require a current task run. `Task_CWD("task-id")` only validates
the id shape, so it may point at a task you plan to create later.

Shell commands also receive `CLARA_USER_ID`, `CLARA_DATA_DIR`, and
`CLARA_APP_ROOT` in their environment. Use `CLARA_APP_ROOT` for app-owned
scripts such as files under `scripts/`.
