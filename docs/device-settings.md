# Device settings

Operator reference for persistence, recovery, and conversion of older
installations. For current usage see [configuration](configuration.md).
Do not run a migration as part of ordinary settings or login operations.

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

## Explicit offline migration

Run as Core's owner, with its home and runtime. `--root` selects the data root,
so a consistent copied root can be used for rehearsal without touching live data.

```sh
node scripts/migrate-device-settings.mjs --root /path/to/copied/.clara --dry-run
node scripts/migrate-device-settings.mjs --root /path/to/copied/.clara
node scripts/migrate-device-settings.mjs --root /path/to/copied/.clara --verify
```

The command opens `app.sqlite` read-only and copies the complete `device_settings`
JSON object without normalizing or dropping fields. A missing row becomes an
explicit empty object, retaining the normal defaults. An invalid source is an
error; it does not get replaced by defaults. Reports contain paths and status,
never values or credentials. Dry-run writes no files. Migration first publishes
the backup, then the primary, without replacing either existing file. An
interruption after backup publication can be resumed if it still matches SQLite.
An existing primary is reported as `preserved-existing`, including a damaged or
different primary. Verification is mandatory and compares both files with the
source object and checks private permissions; it never repairs a mismatch.

Verification is a cutover check. After normal edits, the files may legitimately
differ from the retained SQLite snapshot. Do not rerun migration as a way to
reset or repair later settings, and do not add a permanent boot-time comparison
against stale SQLite values.

## Deployment order

1. Build and test the exact candidate separately from the running installation.
   Rehearse all three commands on a consistent copy. Use SQLite's backup API to
   make a live copy, or stop writers before copying the database and WAL files.
2. Before publishing the candidate to `main`, establish the temporary persistent
   Core startup hold below. Clara's boot updater can otherwise install the new
   code on reboot before conversion. Leave model services running.
3. Let active work finish. Stop Core and manual SOUL-update/settings writers.
   Confirm the container's Core process has exited. Preserve the old build and
   revision, the effective service configuration, a consistent `app.sqlite`
   backup, and any existing settings/backup files. Keep backups private.
4. Install/build the tested candidate while Core remains stopped. Inside the
   `clara` container, as its owner with `HOME=/var/home/aristath`, run:

   ```sh
   cd /var/home/aristath/clara
   node scripts/migrate-device-settings.mjs --root /var/home/aristath/.clara --dry-run
   node scripts/migrate-device-settings.mjs --root /var/home/aristath/.clara
   node scripts/migrate-device-settings.mjs --root /var/home/aristath/.clara --verify
   ```

   Check every command's exit status. `preserved-existing` alone does not prove
   successful conversion. Do not release the hold until verification succeeds.

5. Remove the temporary hold, start only `clara.service`, and verify the running
   revision, authenticated settings API, served settings editor, and phone sync.
   Confirm configured values and the untouched SQLite source. No model prompts
   or GPU jobs are needed. Refresh old browser tabs, then stop deployment work.

Install the temporary startup hold in step 2 on the host as the service owner.
This blocks future starts without stopping the running Core:

```sh
touch ~/.clara-device-settings-migration
mkdir -p ~/.config/systemd/user/clara.service.d
printf '[Unit]\nConditionPathExists=!%%h/.clara-device-settings-migration\n' \
  > ~/.config/systemd/user/clara.service.d/90-device-settings-migration.conf
systemctl --user daemon-reload
```

The hold survives a reboot while migration is unfinished. In step 3, after active
work and manual settings/SOUL-update writers have finished, stop Core:

```sh
systemctl --user stop clara.service
```

After successful conversion, verification, and installation of the intended build:

```sh
rm ~/.clara-device-settings-migration
rm ~/.config/systemd/user/clara.service.d/90-device-settings-migration.conf
systemctl --user daemon-reload
systemctl --user reset-failed clara.service
systemctl --user start clara.service
```

If conversion fails, retain the hold while resolving the issue or restore the
previous build before releasing it. Keep the boot updater on that revision when
rolling back. Before new settings edits, the original SQLite row supports a code
rollback. After edits, preserve the JSON files and reconcile changes or fix
forward; the old code reads a now-stale SQLite snapshot. Never restore an old
whole database over newer unrelated work or alter the retained source row as
part of this migration.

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
