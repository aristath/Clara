# Media library

Open **More → Media library** (`/app/media`) to browse saved images, audio,
video, documents, and other files. The previous `/app/artifacts` address redirects
to the library. Search by filename, filter by type or origin, and browse pages
without the old recent-assets limit. Each file has preview, download, copy-link,
rename, and delete actions.

Images, audio, and video have native previews. Text, JSON, XML, and HTML are shown
as escaped text, limited to the first 64 KiB; download retrieves the full file.
Other formats can be downloaded for their associated application. Media previews
do not start model inference or change Clara's server-side speech playback.

## Saved outputs

Image generation/editing/attachment and speech generation already register their
outputs in the originating user's asset catalog. Voice-clone prompt files are
included too. The library also reads that user's breathing presets directly,
without duplicating their audio.

`save_media(path, filename?)` publishes any other local output, including files
produced by scripts or external generators. It copies a regular file into the asset store and returns its asset ID, filename, MIME type, size,
and stable URL. The original stays in place. File type comes from the source
extension, independently of its optional display filename. This tool defaults to
`wait` because its returned ID/URL may be needed by a dependent step; the normal
`_execution` override is available. It is inherited by worker agents like other
built-in capabilities.

The library indexes published outputs and breathing presets, rather than treating
the entire workspace, model installations, or runtime caches as generated media.
Workspace files remain available through Clara Files.

## Rename and delete

Renaming changes the display/download filename. Asset IDs, URLs, bytes, and
breathing cache identities stay stable, preserving existing chat links and
default-preset selections. A renamed preset's label also appears in Settings.

Deletion requires confirmation in the web view and removes the file and its
catalog entry. Existing links then return 404. Conversations containing a deleted
image remain usable: model input reports that the attachment is unavailable.
Deleting a breathing preset removes its WAV and metadata, clears it if selected
as the user's default, and stops it if it is playing. A deleted active variation
falls back to the remaining default. Preset mutations and generation share an
admission guard. All library operations use the authenticated user's storage.
Library labels are stored separately from breathing generator provenance; even
incomplete preset files can be browsed, renamed, and deleted.

## API

- `GET /api/media?search=&kind=all&source=all&limit=48&offset=0` returns
  `{items, total, sizeBytes}` for the selected filters. `kind` accepts `all`,
  `image`, `audio`, `video`, or `other`; `source` accepts `all`, `generated`, or
  `uploaded`. Limit is 1–200; offsets allow later pages.
- `GET /api/media/:id` serves a file. `?meta=1` returns metadata, `?preview=1`
  returns bounded text `{text, truncated}`, and `?download=1` downloads it.
- `PATCH /api/media/:id` accepts `{filename}` and returns updated metadata.
- `DELETE /api/media/:id` returns `{ok:true}` after deletion.

Ordinary assets keep their `/api/assets/:id` links. Breathing preset IDs are
`breathing:<cache-filename>` and must be URL-encoded. Both media and asset file
responses stream from disk, support single byte ranges for audio/video seeking,
and send private, non-cacheable responses so stale browser caches do not mask
deletion. Active HTML and SVG documents are served as downloads when opened
directly; text previews render them without execution.

Implementation: [library](../src/lib/server/chat/media-library.ts),
[asset storage](../src/lib/server/chat/assets.ts),
[streaming](../src/lib/server/chat/media-response.ts),
[web view](../apps/clara-web/src/routes/MediaLibrary.tsx), and
[save_media](../src/lib/server/tools/media.ts).
