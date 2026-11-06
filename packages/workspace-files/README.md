# Workspace files

The Go application uses this package for Clara's shared `@/` Files workspace:
profile and protected-path authorization, listings, previews, downloads, text and
binary writes, directory creation, renames and recursive deletion. Both requested
paths and resolved symlink targets are checked before creating parents or writing.
Identity revisions remain readable and immutable through Files.
Authentication records, pairing credentials, initialization guards and storage
publication stages are unavailable through Files, including symlink aliases.

`Owner.Write` creates complete files exclusively or overwrites an authorized
regular file while retaining its permissions, inode and links. The public upload
handler receives multipart files before publication; an interrupted input does not
publish a partial upload. `Workspace.Open` opens an authorized regular file and
rechecks its identity and canonical path before returning a stream. The remaining
Node attachment consumers stream those bytes from Core's private socket rather
than opening files themselves. FIFOs and devices cannot block regular-file reads
or writes.

Listings preserve directory-first locale order, previews retain their existing
byte limits and UTF-8 behavior, and modification timestamps use millisecond
rounding. All filesystem mechanics use [storage](../storage).
Filename ordering uses the host's ICU 78 runtime (`libicui18n.so.78`), matching
the deployed Node 24 `en-US` collation. The Go binding loads it directly without
requiring ICU development headers or the Node execution host. The captured
comparison matrix includes canonical equivalents, Greek, emoji and replacement
characters; no application collation table is maintained.

## Ordinary file tools

Core's `write_file` callback uses this same owner's alias/inode write queue and
prepared continuation. It preserves ordinary overwrite/append behavior, including
permissions and hard links, and does not create missing parent directories.
Authorization checks the requested path, pinned parent and opened target before
publishing through shared storage. Interrupted writes retain their original inode,
intended bytes and append offset; recovery completes matching partial bytes or
waits for the original storage to return. No second writer or receipt files are
introduced.

## Scratchpad

The same application owner supplies scratchpad tools, reads, writes, JSON and
recursive listings under `scratchpad/<user-id>/`. Its path rules intentionally
differ from Files: `@` is literal, parent links are followed, append follows a
final link and retains its inode, and overwrite replaces a final link with a
complete file.

The native owner orders writes through canonical paths and inode aliases. A
prepared append retains its original directory identity and byte offset; recovery
completes only the missing suffix, recognizes already published bytes, and
preserves foreign replacements. Private callers retain Go-authored continuations
across connection or owner replacement. No extra receipt files or persistent
indexes are used.

Go owns JSON parsing/formatting and selected-entry ordering. The Node boundary
preserves JavaScript `toJSON` and special-number representations and presents the
existing `SyntaxError` diagnostics. Equivalent numeric limits are normalized;
existing read and listing limits remain unchanged.

Run race tests and vet with `npm run workspace-files:check`. The application links
this package directly. `testdata/predecessor.json` captures 77 original Files
operations and final filesystem contents; the native replay checks normalized
roots/timestamps, bytes, modes, aliases and errno. Scratchpad captures and recovery
checks cover JSON, partial UTF-8 appends, concurrent aliases, owner replacement,
profile isolation and healthy work during storage repair.
