# Media

Go implementation of Clara's existing asset storage and media catalogue. Existing
IDs, files, sidecars, URLs, permissions, search results and application interfaces
are retained. There is no data conversion, compatibility backend or new durable
index.

An ordinary asset consists of its immutable bytes and one authoritative
`<id>.meta.json` record in the owner's `assets/` directory. The record preserves
unknown fields and full provider provenance. The package owns publication,
metadata parsing and edits, hashing and image facts, image reuse, read visibility,
library filtering/ranking/paging, and deletion planning and local cleanup.
Filesystem signatures cache unchanged records in memory. Core forwards filesystem
watch hints; query-time reconciliation still detects missed events. Damaged
records are isolated and reads never replace them.

Publication flushes bytes before publishing metadata atomically. Failures after
metadata publication are reported distinctly so callers retain the published
bytes. Deletion retains the existing canonical deletion marker and `.deletions/`
intent until local and backend cleanup finish. Shared derivatives, backend jobs
with another media owner, and pending work retain their existing protections.
Core supplies current conversation/playbook/action references to the planner; the
package does not take ownership of those other domains or create a reference DB.

Core keeps authentication and profile selection, HTTP streaming/range responses,
generation models and jobs, and playback. Breathing presets keep their existing files and playback lifecycle;
the catalogue merges their metadata into the same query results. Regeneration
continues to use saved provider settings through the existing job system. These
integrations are callers of the media package, not duplicate storage engines.

Build with `npm run media:build`; run Go race tests and vet with
`npm run media:check`. `.bin/media` accepts LF-delimited JSON requests over stdin
and emits one JSON reply per request. The same supervised synchronous transport
serves the conversation engine, preserving existing synchronous callers and
mutation ordering. It uses pipes and memory, without transport files or a network
service. A separate `--stream` upload process accepts framed binary input with an
explicit completion marker; truncated or cancelled transfers cannot publish.
The child opens the destination before requesting input, and failures stop transfer
while preserving the original input or filesystem error.
Publication marks the local catalogue dirty for the next query; a failed cache
hint cannot turn a completed save into a failed upload. Image reuse forwards
pending filesystem notifications before checking existing records.
A private `--process` invocation handles video inspection, first/middle/last frame
extraction, stitching, and AVIF/HEIC/HEIF conversion for uploads and model input.
It uses the shared process runtime for direct arguments, binary output, admission,
cancellation and owned-session cleanup. Catalogue queries remain independent of
codec work. Video operations use Core's configured ffmpeg/ffprobe paths; image
normalization tries ffmpeg, magick, then convert from the existing process PATH.

Generated files publish directly through this package. Stitch dimensions publish
with the initial metadata. Retained publication retries never rerun the codec;
existing-byte recovery verifies content and preserves accepted metadata edits.
Core asks the serialized catalogue owner to apply inherited classification,
including updates to shared derived media in their actual owning catalogue.
Core coalesces identical requests per user and removes acknowledged temporary
workspaces after an interrupted owner. Reused assets and ordinary model reads
create no temporary files. Original source bytes remain unchanged.
Existing upload limits and caller cancellation remain in their existing owners.
No environment-variable configuration, model selection or new policy caps are
introduced by this package.

`testdata/predecessor.json` was captured from the original TypeScript code using
synthetic private profiles, records and presets. It includes 477 full library
results, 8 tag-query results, 1,520 MIME/dimension cases, and filename/ID cases.
Go tests cover file publication failures, cache behavior, caller isolation,
exclusive IDs, reuse and interrupted uploads/deletions. The existing TypeScript
integration and browser tests exercise the unchanged APIs and UI against Go.

`testdata/processing` contains disposable media and captured TypeScript processing
results. Tests compare frame bytes, stitched output and metadata, mixed audio,
and normalized model images. Real-process tests cover cancellation, owner loss,
converter fallbacks, classification, user isolation and publication recovery.
