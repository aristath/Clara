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

## Playbook working directories

The restored [playbook runtime](playbooks.md) supports `PLAYBOOK_CWD`, `Playbook_CWD()`, and
`Playbook_CWD("other-playbook")`. The first two require an active playbook context and resolve
to that playbook's working directory; the named form resolves another playbook's directory.
The default is `@/playbooks/artifacts/{{playbook-id}}`. Shell environment references
`$PLAYBOOK_CWD` and `${PLAYBOOK_CWD}` retain their normal shell meaning.
