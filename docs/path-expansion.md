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

## Files browser access

Files keeps the shared `@/` root. Under `@/users/`, a signed-in user sees only
and can access only their own profile directory. For example, User-1 can browse
`@/users/user-1/memories/clara_memories/records/` and edit those Markdown files in the existing
editor. Other profiles are excluded from directory listings and rejected by
reads, downloads, writes, uploads, renames and deletes, including symlink aliases.

Identity revision files are readable by their owner but remain immutable in
Files; use the existing identity editor to publish a new version. Profile roots,
the `users/` container, shared credentials and pipe credentials remain protected.
Rejected writes do not create parent directories.

## Playbook working directories

The restored [playbook runtime](playbooks.md) supports `PLAYBOOK_CWD`, `Playbook_CWD()`, and
`Playbook_CWD("other-playbook")`. The first two require an active playbook context and resolve
to that playbook's working directory; the named form resolves another playbook's directory.
The default is `@/playbooks/artifacts/{{playbook-id}}`. Shell environment references
`$PLAYBOOK_CWD` and `${PLAYBOOK_CWD}` retain their normal shell meaning.
