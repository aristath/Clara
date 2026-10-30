# Workspace files

Go owner for Clara's shared `@/` Files workspace. It implements path resolution,
profile ownership and protected-path checks, directory listings, text previews,
text and binary writes, directory creation, renames, deletion, file inspection,
and publication of completed uploads. Existing paths, file contents, API routes,
create-versus-overwrite behavior, and preview limits are retained.

TypeScript supplies the authenticated profile with every request and keeps its
existing public function signatures. It also retains locale-sensitive listing
order and Node's byte transport. Text and binary writes share one transfer path
to an authorized destination, keeping file contents out of the JSON pipe.
Downloads use a validated file path; stream uploads write a temporary file,
flush it, and ask Go to publish it only when the source completes.
Failed transfers remove their temporary file.
Once bytes are complete, a lost worker connection retries metadata receipt or
publication without consuming the source again. Publication retries recognize
only the same staging file's hard link; unrelated destinations remain collisions.
Completed file writes stay available while the native worker reconnects.
Permissions are checked before any upload bytes are consumed or parents created.
Both requested paths and resolved symlink targets are checked.
Publication forwards only its supported options; request ownership, operation,
root, destination, and staging source remain controlled by the caller interface.

Rename, deletion, and staged publication first capture Go-authored file identities
and versions. Core retains that small snapshot in memory until the reply arrives.
After a lost reply, a replacement worker recognizes a completed rename or
publication, acknowledges an already removed original, or resumes unchanged work.
Replacement files are preserved, and conflicting edits are reported for refresh
rather than replayed over. Recursive directory creation is already idempotent.

The native worker is stateless. Every request observes the current filesystem, so a
repaired file or a replacement worker needs no persistent index, initialization
marker, migration, or recovery records. It uses the existing supervised Go pipe
bridge. No new service, configuration, or environment variables are introduced.
Independent requests run concurrently, with complete replies matched by request
ID, so slow file operations do not block synchronous metadata lookups.
Modification timestamps use Node's millisecond rounding.

Build with `npm run workspace-files:build`; run race tests and vet with
`npm run workspace-files:check`. The regular application build includes the
`.bin/workspace-files` executable, and `npm run go:check` discovers this module.

`testdata/predecessor.json` records 77 operations captured from the original
TypeScript implementation, covering paths, MIME types, listings, previews,
UTF-8 boundaries, binary writes, collisions, symlinks, streamed reads/writes,
interrupted transfers, and final filesystem contents. Root paths and wall-clock
modification timestamps are normalized; filesystem failures retain their errno.
Go tests also cover authorization before side effects, repaired storage,
idempotent staged publication, immutable identity revisions, and request isolation.
