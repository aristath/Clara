# Shared storage

All first-party Go owners use this module for filesystem access. `filesystem.go`
is the native filesystem boundary; it preserves errno, caller permissions and
workspace symlink behavior. Record owners use `ReadRegularFile` and `ReadDirectory`
for private runtime data. Authorization, record formats, transactions, retry
scheduling and incomplete-work protection remain in their domain packages.
`ExecutableFile` checks effective execute access, including symlinks and ACLs,
for owners resolving commands in a caller-selected search path.

`AtomicWrite` and `WriteFile` report publication separately from a failed final
flush. Keep published work and retry confirmation with `ConfirmPublication`.
`PublishDirectory` publishes complete private directories without replacing an
existing destination. `RemoveRegular` can retry a completed unlink's directory
flush. `MkdirAllDurable` confirms each new directory entry before descendants
or file contents are published. Its boundary is the nearest established parent;
failed preparation removes only newly created empty directories for retry.
Directory publication writes and syncs files directly inside its unpublished
stage, then flushes the staged directories before the single final publication.
Private store initialization uses `MkdirAllDurable` before creating records.
The general `MkdirAll` entrypoint provides the same durability for authorized
symlink paths. Existing stores do not require read access to unrelated ancestors.
`ReplaceFile` shares the publication mechanics for authorized paths with existing
parent directories, preserving parent symlinks, destination-link replacement and
caller-selected umask-filtered permissions. `AtomicReplaceInRoot` provides scoped
replacement of an authorized entry, including a damaged metadata link or FIFO,
without following it. `UnlinkInRoot` removes a file entry without following links
or removing directories; its owner retains the intent and confirms the directory
flush. `ReplaceFilePreservingMode` retains existing permissions across a stricter writer
umask, flushing the mode before publication. `WriteFile` retains private runtime
record policy. `WriteContents` follows destination links and retains the existing
file identity and permissions for ordinary in-place edits. It flushes bytes and
the destination directory; `ConfirmFileWrite` confirms already matching contents
after an interrupted acknowledgment. Owners retain intended bytes through partial
writes and schedule recovery. `RemoveTree` confirms recursive removal and can
retry its final directory flush without following a target symlink. It preserves
symlink-parent and trailing-directory semantics; an empty target is a no-op.
`ClaimWriter` shares exclusive writer ownership and PID-reuse checks;
callers retain a published claim even if its flush needs recovery.
`SnapshotDirectory` and `DirectoryIdentity.Check` bind retained work to the
original directory across worker restarts, while allowing ordinary content edits
and restoration after a temporary outage. Directory identity uses the filesystem
ID and inode, so a changed mount device number after reboot does not reject the
same directory.
`FileSnapshot` preserves the existing device/inode and content-version wire
format. `PrepareDeletion` and `DeletePrepared` share before-image checks for
workspace and playbook deletion; recovery preserves newer replacements. Domain
owners still authorize paths, choose unlink/tree removal and retain pending work.

`jsonvalue` owns ordered JavaScript values, numeric and boolean coercion,
canonical encoding, UTF-16 operations and the existing ordinary-map codecs.
Map encoding and ordered encoding remain
separate contracts. `records` owns checksummed envelopes. Automation event and
outbox behavior lives in `../automation-events`, outside filesystem storage.

`npm run go:check` checks the filesystem boundary, then runs race tests and vet
across the local modules. `node scripts/check-go-filesystem.mjs` runs only the
boundary check. Tests may use native filesystem calls to construct faults.
