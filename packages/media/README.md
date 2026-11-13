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
Filesystem signatures cache unchanged records in memory. Library queries
reconcile sources, and image reuse refreshes authored metadata before choosing
an identity. Damaged records are isolated and reads never replace them.

Publication flushes bytes before publishing metadata atomically. Failures after
metadata publication are reported distinctly so callers retain the published
bytes. Opened original directories anchor byte and metadata staging, publication,
unlink and cleanup across pathname moves. Accepted reads and codec inputs hold
the original files open; existing byte-file symlinks remain supported.
Deletion retains the existing canonical deletion marker and `.deletions/`
intent until local and backend cleanup finish. Settled backends leave the existing
intent's remaining target list; accepted cleanup retries only local acknowledgement. Shared derivatives, backend jobs
with another media owner retain their existing protections. Explicit library
deletion first saves its cancellation intent, cancels work using the target,
and waits for that work to settle before removing files. Completed tool receipts
do not block deletion. The intent also resumes cancellation after a restart or
client disconnect. Other cleanup callers continue protecting pending work.
Go Core discovers current conversation/action/profile references using their
existing owners. The playbook execution host supplies its actual pending records;
no second playbook store or reference database is created.
Core owns deletion coalescing, backend selection, settlement and the retry timer.
Its existing physical-call owner retains Python cleanup and video DELETE replies
until canonical acknowledgement. Lost replies and Core replacement reuse those
outcomes. A damaged intent cannot block independent cleanup; unavailable reference
inventories prevent destructive decisions.

Go Core composes one shared `media.Owner` for the application APIs and native
tool/playbook callers. It owns authentication/profile integration, streaming,
ranges and catalogue application policy. Core also owns generation recipe/provider
orchestration and publication. Native execution owns speech and breathing playback.
Archived breathing media uses this same media owner for inventory, labels and
deletion, retaining the existing WAV, generator JSON and label JSON files. Core's
pending mutation retains the original label publication or file observations;
recovery confirms applied writes, finishes partial unlinks and preserves newer
replacements. Playback cancellation and saved preferences stay with the audio and
settings owners. No archive journal or separate metadata owner is created.

Retained imports and metadata edits use positive record observations from the
same catalogue cache. Missing metadata or bytes waits for repair; ordinary library
scans continue isolating damaged records. Explicit deletion observations prevent
old imports from recreating deleted assets. A new explicit codec operation may
still regenerate a deterministic derivative ID. These observations travel with
the owner's existing recovery checkpoint; they add no persisted index or ledger.

Run Go race tests and vet with `npm run media:check`. Core's private media query,
framed upload and processing endpoints all use the same owner. Uploads require an
explicit completion marker, and destination readiness precedes input consumption.
Truncated or cancelled uploads cannot publish metadata. A killed owner may leave
an uncommitted prefix; retained publication verifies every existing byte before
resuming it. Accepted metadata, conflicting bytes and hard-linked files prevent
prefix extension.

There is no separate media catalogue, upload or processing executable. Codecs
use the shared process runtime with direct arguments, binary output, admission,
cancellation and owned-session cleanup. The existing execution host retains
child PID/birth observations and acknowledges publication observations before
Go accepts derived bytes. Codec work never holds the catalogue lock. Configured
ffmpeg/ffprobe and existing magick/convert normalization remain supported.
Failed interrupted-child cleanup retains that same identity for local retry;
it does not replay the codec. Uploads, codecs, publication and deletion settlement
remain visible in existing active-operation observations until they settle.

Generated files publish directly through this package. Stitch dimensions publish
with the initial metadata. Retained publication retries never rerun the codec;
existing-byte recovery verifies content and preserves accepted metadata edits.
Core coalesces identical requests per user and removes acknowledged temporary
workspaces after an interrupted owner. Reused assets and ordinary model reads
create no temporary files. Original source bytes remain unchanged.
Go HTTP retains existing upload limits, multipart MIME/transfer semantics and
filename normalization; caller cancellation reaches the shared processing owner.
No environment-variable configuration, model selection or new policy caps are
introduced by this package.

`testdata/predecessor.json` was captured from the original TypeScript code using
synthetic private profiles, records and presets. It includes 477 full library
results, 8 tag-query results, 1,520 MIME/dimension cases, and filename/ID cases.
Go tests cover file publication failures, cache behavior, caller isolation,
exclusive IDs, reuse and interrupted uploads/deletions. Native integration and retained browser tests exercise the public APIs and UI.

`testdata/processing` contains disposable media and captured TypeScript processing
results. Tests compare frame bytes, stitched output and metadata, mixed audio,
and normalized model images. Real-process tests cover cancellation, owner loss,
converter fallbacks, user isolation and publication recovery.

Pure image-conversion policy and video configuration are direct Go calls. The
retired Node calculation selectors, catalogue-close/invalidation commands and
JSON request/reply framing are removed. Native failure fields still retain
publication state, filesystem causes and actionable media error codes through
the same media owner.
