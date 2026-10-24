# Device settings

Operator reference for persistence and recovery. For current usage see [configuration](configuration.md).

Device-wide settings live in `~/.clara/shared/settings.json`: model endpoints and
credentials, reasoning levels, audio settings, MCP servers, tool permissions,
autonomy, memory backend configuration, and SOUL-update preferences. The root is
derived from Core's home, not its workspace. The existing settings editor, tools,
background services, manual SOUL-update script, and phone bridge all use the same
settings loader. Runtime device-settings reads and writes do not access SQLite.

User preferences remain in `users/<user-id>/settings.json`. Authentication and pairing use their [security files](authentication-storage.md);
Clara's expression uses [shared status](status.md). No source database record or table is removed or updated.

## Saving and recovery

The JSON contains the configuration itself, without a wrapper or history schema.
Existing defaults, environment fallbacks, normalization, and editing contracts
are unchanged. Explicit false, zero, empty strings, and empty arrays remain values.
Saving publishes private, flushed files using the existing atomic-write helper.
`settings.json.bak` retains the previous valid configuration; the initial save or
migration gives both files the initial configuration. Files use mode 0600.

Each read retries `settings.json`. Known fields, including nested fields, are
checked for valid types before accepting a file as last-good. MCP entries require
a string name. Partial settings and unknown fields are preserved.
If the file cannot be read or contains malformed fields, Core uses the last valid
configuration loaded by that process, or the backup after a restart, and warns
without exposing credentials. Reads never repair or overwrite damaged files.
A missing primary can also recover from the backup. Saving explicitly repairs a
damaged primary using the recovered configuration and the user's edits. If no
valid configuration can be recovered, reads and saves report the problem rather
than replace damaged files with defaults. A genuinely new installation with
neither file starts with the usual defaults.

A failure before publication propagates an error without notifying clients or
applying dependent runtime changes. On the first save, publishing the initial
backup already makes the settings visible through recovery, even if the primary
cannot be published. After settings become visible through either file, a later
failure retains the visible settings, notifies clients, and reconciles runtime
consumers. The save still reports that it did not finish and asks the user to retry.
For later saves, the previous valid configuration remains in the backup.
Device saves explicitly publish the same global
`settings` sync hint previously supplied by SQLite. Phone snapshots retain their
existing allowlist and never include credentials. Successful recovery or a later
save retries the normal path; no persistent failure latch is introduced.

## Shared context and recall policy

`contextSize` and `memoryContext` now belong in `shared/settings.json`, alongside model selection and compaction. The web and Android editors save them with device settings. Profiles retain their workspace and owned breathing preset. A shared ceiling still respects the capacity advertised by each selected model; memory and chat ownership are unchanged.

Before starting this revision on an existing installation, stop Core and manual settings writers, then run with Node 24 from the checkout:

```sh
node scripts/migrate-context-settings.mjs --root /var/home/aristath/.clara --source-user user-1
node scripts/migrate-context-settings.mjs --root /var/home/aristath/.clara --source-user user-1 --apply
node scripts/migrate-context-settings.mjs --root /var/home/aristath/.clara --source-user user-1
```

The first command is a dry run. The last must report `already-migrated`. Conflicting profile values require an explicit `--source-user`: supplied fields from that profile take precedence, followed by existing shared fields, then values on which the remaining profiles agree. Conflicts without a selected value stop conversion before writes. This installation uses User 1's existing tuning, including its 10-second recall timeout, as the shared policy. If all values agree, `--source-user` is optional.

Conversion copies the original settings files to private `shared/context-settings-migration-backups/`, writes the policy to both canonical shared settings and its recovery backup, and removes only `contextSize` and `memoryContext` from profile settings. Chats, identity documents and memories are not read or rewritten. Rerunning after conversion preserves later shared edits; the runtime has no profile fallback or boot-time migration. Do not roll back to the old code without restoring the profile settings from the private backup.
