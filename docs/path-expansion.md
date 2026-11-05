# Path Expansion (`@/` and `~/`)

Clara expands path shorthands after tool JSON parsing.
Expansion visits every string, including nested arguments, prompt text, and
shell commands; it is not restricted to `path` fields. Quote a path for the
shell when it can contain spaces: expansion itself is not shell escaping.

| Shorthand | Resolves to                  |
| --------- | ---------------------------- |
| `@/`      | Clara data root, `~/.clara/` |
| `~/`      | Host home directory          |

`@/` is not the active user's profile workspace. It is always the shared Clara
data root.

Examples:

```text
@/subconscious-topics/    -> ~/.clara/subconscious-topics/
@/skills/example/SKILL.md -> ~/.clara/skills/example/SKILL.md
```

Shell commands also receive `CLARA_USER_ID`, `CLARA_DATA_DIR`, and
`CLARA_APP_ROOT` in their environment. Use `CLARA_APP_ROOT` for app-owned
scripts such as files under `scripts/`.

Songya MCP arguments and retained legacy memory tool arguments (`memory_create`, `memory_read`, `memory_update`, `memory_delete`,
`memory_search`, `memory_list`, `memory_vocabulary`,
`memory_graph`) remain literal data. For `run_playbook`, inputs named in the
folder's `verbatimInputs` array are also preserved; other inputs expand normally.
Raw `write_file` content is otherwise subject to the same expansion as other
chat tool arguments, so inspect literal shorthand examples when authoring files
that must retain them. This is why playbook prompts/evidence should declare
literal input names explicitly.

## Files browser access

Files keeps the shared `@/` root. Under `@/users/`, a signed-in user sees only
and can access only their own profile directory. For example, User-1 can browse
`@/users/user-1/memories/clara_memories/records/` and edit those Markdown files in the existing
editor when that collection exists in User-1's profile. The active memory collection
may instead use the shared `clara` scope; the [memory tools](memory.md) handle
that configured location without requiring a Files path. Other profiles are excluded from directory listings and rejected by
reads, downloads, writes, uploads, renames and deletes, including symlink aliases.

Identity revision files are readable by their owner but remain immutable in
Files; use the existing identity editor to publish a new version. Profile roots,
the `users/` container, shared credentials and pipe credentials remain protected.
Rejected writes do not create parent directories.

## Playbook working directories

The [playbook runtime](playbooks.md) supports `PLAYBOOK_CWD`, `Playbook_CWD()`, and
`Playbook_CWD("other-playbook")`. The first two require an active playbook context and resolve
to that playbook's working directory; the named form resolves another playbook's directory.
Markdown definitions default to `@/playbooks/artifacts/{{playbook-id}}`; folder
definitions default to their own definition directory unless `cwd` is configured.
Shell environment references
`$PLAYBOOK_CWD` and `${PLAYBOOK_CWD}` retain their normal shell meaning.

These tokens expand in model tool arguments and declarative step templates, not
in arbitrary JavaScript. For a folder orchestrator's direct `tool()` or
`toolResult()` calls, construct absolute paths from `playbook.cwd`/`playbook.dir`.
For shell commands, `$CLARA_DATA_DIR`, `$CLARA_APP_ROOT`, and `$CLARA_USER_ID` are
real exported environment variables. `PLAYBOOK_CWD` is not automatically exported.

Sources: [workspace expansion](../src/lib/server/core/workspace.ts),
[literal tool arguments](../src/lib/server/tools/argument-paths.ts), and
[file access](../src/lib/server/files/workspace.ts).
