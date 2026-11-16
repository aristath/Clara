# File-based media metadata

This is an operator reference for persistence and repair. For normal browsing, tagging, descriptions, rename,
and deletion, Clara uses the [media-library tools and UI](media-library.md).
Those operations do not require editing raw sidecars.

The independent [Go media package](../packages/media/README.md) owns asset storage,
metadata and catalogue queries. Core retains its existing application interfaces
and supplies profile context, reference discovery and canonical publication.

Ordinary media files keep their existing paths and IDs. Each asset's authoritative
record is `users/<user-id>/assets/<asset-id>.meta.json`. The JSON contains `id`, `storageKey`, `filename`, `mimeType`,
`sizeBytes`, `sha256`, `width`, `height`, `source`, `createdAt`, `description`,
`people`, `tags`, and `provenance`. Unknown legacy columns and nested provenance
fields survive migration and later edits. `filename` is the editable display and
download name; `storageKey` locates the unchanged bytes in the same directory.
URLs and absolute paths are derived. Missing bytes do not discard the record.

Image-app attachments instead retain `imageApp.jobId` and `imageApp.linkId` in
the same metadata catalogue, with no local `storageKey` or image copy. The existing
media owner validates that identity; a damaged mixed local/app record cannot
fall back to local ownership. Authenticated byte reads use the private image
client. See [image ownership and deletion](images.md#files-editing-and-deletion).

The per-user catalogue is an in-memory, rebuildable view of sidecars. Library
reads reconcile the directory after the existing one-second scan interval;
unchanged records reuse their signatures. Direct ID lookups check that item's
files. Image reuse refreshes authored metadata before selecting an identity.
There is no Node watcher or phone-sync media mirror. API/tool fields, filters,
scoring and pagination retain their contracts. Breathing presets keep their
separate storage and playback owner.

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

Deletion uses the canonical sidecar marker and existing `.deletions/` intent.
Core cancels or settles work using the target and reconciles references before
removing owned bytes/backends and acknowledging cleanup. Interrupted deletion
remains hidden and resumes through the same intent. Damaged progress cannot
authorize new destructive work; unavailable reference inventories defer cleanup.
Deleting an image-app attachment releases only its retention link, preserving
the image application's original. See [media ownership](../packages/media/README.md).
