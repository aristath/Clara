# File-based media metadata

This is an operator reference for persistence and repair. For normal browsing, tagging, descriptions, rename,
and deletion, Clara uses the [media-library tools and UI](media-library.md).
Those operations do not require editing raw sidecars.

The independent [Go media package](../packages/media/README.md) owns asset storage,
metadata and catalogue queries. Core retains its existing application interfaces
and supplies profile context and filesystem watch hints.

Ordinary media files keep their existing paths and IDs. Each asset's authoritative
record is `users/<user-id>/assets/<asset-id>.meta.json`. The JSON contains `id`, `storageKey`, `filename`, `mimeType`,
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
serialize metadata patches without an asynchronous gap. A failure after
publication reports that the change was applied and can be retried; it must not
remove already-published media bytes.

Readers validate the canonical sidecar and exclude malformed records from the
catalogue. Healthy assets remain available. Repairing the sidecar is noticed on
the next access or refresh. Reads leave malformed files untouched, and warnings
identify records without printing their contents.

Deletion first publishes a deletion marker in the canonical sidecar, then removes
the media bytes and finally the marker, flushing directory changes. An interrupted
deletion stays hidden and a later catalogue refresh finishes cleanup.
