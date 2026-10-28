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
initialization gives both files the initial configuration. Files use mode 0600.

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

`contextSize` and `memoryContext` belong to `shared/settings.json` and apply to all profiles.
Profile preferences do not override them. The settings API writes the canonical file and its recovery copy.
