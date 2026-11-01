# Identity

Go owner for Clara's SOUL and USER revisions. All filesystem I/O goes through
`packages/storage`; identity owns revision numbering, formats, compositions,
checksums, ownership, edit conflicts, seeding, restoration and recovery decisions.

The TypeScript facade keeps synchronous reads and the existing conflict/validation
error classes. Mutations are awaited so recovery yields to Core instead of blocking
its event loop. HTTP, tool and UI results remain unchanged. It supplies the current profile, configured
main profile, existing users directory, seed path and clock through the existing
supervised Go bridge. No configuration, environment overrides, migration,
alternate backend, persistent index or recovery sidecars are added.

USER revisions retain their numbered Markdown files and JSON metadata header.
SOUL revisions retain their numbered directories with exact module bodies and a
checksummed manifest. Each complete SOUL directory is published exclusively.
Another writer's revision, including an occupied empty directory, is preserved.

Damaged revisions remain in place and occupy their numbers. Reads recover the
newest complete predecessor. Chat can continue without an unavailable identity;
editors receive diagnostics and cannot turn damaged history into a fresh empty
document. Deliberately cleared identities stay cleared, and seeding initializes
only missing history. Restoration appends a new revision.

Foreground and subconscious modules and their ordered compositions stay separate.
The internal Clara scope uses the configured main profile's SOUL. Identity file
access checks both requested and canonical paths, including symlink aliases.
The shared browser SOUL helpers continue to support editing and proposal views.

Core queues writes by their Go-resolved identity owner. Combined editor saves
prepare both documents before publishing either and stay together with respect
to other editor, tool, seed and restore writes in Core. Other profiles can continue
while one owner waits for storage recovery.

Mutations first prepare the exact intended revision. Core retains this value until
publication is acknowledged. After a lost worker reply, the revision's existing
content, timestamp and definition identify the completed publication. Recovery
confirms the directory flush and returns that receipt, preserving any newer edit.
Forced restores therefore cannot append another revision during transport replay
or a post-publication flush retry. Temporary filesystem failures and unreadable
publication receipts keep the prepared operation pending until recovery. Prepared writes are bound to the original
directory identity through storage. Missing or replaced directories leave the
write pending until the original storage is restored. Numeric version strings
are normalized; unclear version input never becomes an invented zero.

Storage uses short temporary names so publication supports the filesystem's full
destination-name range. Before publication, filename/path errors that require
corrected input return a repair message and release the owner queue. The editor
retains the draft for correction. Already-published work continues reconciliation.

`npm run identity:build` builds `.bin/identity`. `npm run identity:check` runs the
native race tests and vet. The normal application build includes this worker.

`testdata/predecessor.json` captures 51 operations from the TypeScript implementation
at `98ef4649`, using a fixed clock and isolated synthetic profiles. Its replay
compares returned results, errors and complete final revision files. Native and
integration checks also cover concurrent writers, damaged history, private voice
isolation and repeated worker interruptions before and after publication.
