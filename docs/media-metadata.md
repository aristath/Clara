# File-based media metadata

This is an operator reference for persistence, repair, and one-time conversion
of a SQLite installation. For normal browsing, tagging, descriptions, rename,
and deletion, Clara uses the [media-library tools and UI](media-library.md).
Those operations do not require running a migration or editing raw sidecars.

Ordinary media files keep their existing paths and IDs. Each asset's authoritative
record is `users/<user-id>/assets/<asset-id>.meta.json`, with a private last-good
`.bak` alongside it. The JSON contains `id`, `storageKey`, `filename`, `mimeType`,
`sizeBytes`, `sha256`, `width`, `height`, `source`, `createdAt`, `description`,
`people`, `tags`, and `provenance`. Unknown legacy columns and nested provenance
fields survive migration and later edits. `filename` is the editable display and
download name; `storageKey` locates the unchanged bytes in the same directory.
URLs and absolute paths are derived. Missing bytes do not discard the record.

The per-user catalogue is an in-memory, rebuildable view of these sidecars.
Unchanged records are not reparsed on every query. File watches invalidate the
view and signal sync; library reads also reconcile after a one-second scan
interval to detect missed events. This is a query-time fallback, not a separate
background indexing job. Direct ID lookup checks that item's file signatures. App mutations signal
sync explicitly, replacing the old asset-table triggers. Existing sync wire rows,
media APIs, tool fields, filters, scoring, and pagination remain compatible.
Breathing presets retain their separate existing storage, playback, and IDs.

## Writes and recovery

Metadata is written privately using the existing atomic-file helper. Media bytes
are flushed before metadata publication. Synchronous read/modify/replace sections
serialize app metadata patches without an asynchronous gap. Updates preserve the
previous valid record in `.bak`. A failed save after publication reports that the
change was applied and can be retried; it must not remove already-published bytes.

Readers isolate damaged records, use the latest valid process copy or backup, and
retry when files change. Recovery does not automatically overwrite the damaged
file. Explicitly saving a recovered item repairs its primary. If neither source
is readable, the rest of the library remains usable and the damaged files remain
available for repair. Warnings identify records without printing their contents.

Deletion first publishes a deletion marker to both metadata recovery sources,
then removes bytes and backup, flushes the directory, and finally removes the
primary marker. An interrupted deletion stays hidden and a later catalogue refresh
retries cleanup. Backup recovery cannot revive it. Unrelated assets are unaffected.

## Explicit offline migration

The command reads each user's `.state.sqlite` in read-only mode. It never changes
source rows, schemas, databases, or media bytes. It creates missing sidecars and
backups without overwriting an existing revision, including a differing revision.
Older schemas receive the same empty optional metadata the app previously exposed.

```sh
node scripts/migrate-media-metadata.mjs --root /path/to/copied/.clara --dry-run
node scripts/migrate-media-metadata.mjs --root /path/to/copied/.clara
node scripts/migrate-media-metadata.mjs --root /path/to/copied/.clara --verify
```

Dry-run does not write. A partial conversion can be resumed. Completion requires
comparing every source record with its sidecar and backup. Verification repeats
those comparisons and checks private permissions; counts alone are insufficient.
Conflicting destinations remain unchanged and must be reviewed before cutover.

Each completed user migration receives `.media-migration-complete.json` in the
user directory. This is a completion marker, not a metadata index. Keep it with
backups: rerunning migration after cutover must not re-import assets intentionally
deleted since then. Completed users are skipped on subsequent conversion runs.
`--verify` remains an exact cutover check; later legitimate edits/deletions can
make it report differences from the retained SQLite snapshot. It never repairs
or resets newer metadata. Runtime does not read SQLite as a fallback.

## Deployment and cutover

1. Pass the development gate and rehearse all CLI modes on consistent copied user
   databases, made with SQLite's backup API. Include users with empty libraries.
2. Before pushing to `main`, prevent premature Core startup by creating
   `~/.clara-media-migration` and a temporary user-unit drop-in:

   ```ini
   [Unit]
   ConditionPathExists=!%h/.clara-media-migration
   ```

   Use `~/.config/systemd/user/clara.service.d/90-media-migration.conf` and reload
   the user manager. The hold must survive reboot without stopping the current
   Core. Leave model services alone.

3. Check active chat, queue, tool, and media work. Let work finish before stopping
   Core and any manual metadata writers. Confirm Core has exited. Preserve the
   previous revision/build, effective unit configuration, consistent user databases,
   and existing sidecar/backup/completion-marker files in a private backup folder.
4. Install/build the tested candidate using the production toolbox and owner
   environment described in [operations](operations.md#build-and-activate-an-authorized-release).
   With Core stopped, run dry-run, conversion, and verification against the live
   root inside that toolbox. Check exit status and source database/WAL hashes.
5. Only after verification succeeds, remove the hold/drop-in, reload the user
   manager, and start `clara.service`. Perform one focused check of the revision,
   service/health, authenticated library filtering/details, an existing attachment,
   paired browser access, and served web artifact. No prompts or GPU jobs are needed. Stop
   deployment work once these checks pass.

If conversion fails, keep the startup hold and original SQLite sources intact.
Correct the specific issue and resume rather than starting new code against a
partially converted library. Rollback uses the preserved build and databases;
after new file-based edits, reverting to old SQLite would lose visibility of
those newer changes and requires an explicit data reconciliation decision.
