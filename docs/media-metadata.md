# File-based media metadata

This is an operator reference for persistence and repair. For normal browsing, tagging, descriptions, rename,
and deletion, Clara uses the [media-library tools and UI](media-library.md).
Those operations do not require editing raw sidecars.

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
