# Device settings

Operator reference for persistence and recovery. For current usage see [configuration](configuration.md).

Device-wide settings live in `~/.clara/shared/settings.json`: model endpoints and
credentials, reasoning levels, audio settings, MCP servers, tool permissions,
autonomy, automatic recall invocation, and SOUL-update preferences. The root is
derived from Core's home, not its workspace. The existing settings editor, tools,
background services and native SOUL operator command all use the same
settings owner. Device settings use the shared JSON record, owned by the
[Go settings package](../packages/settings/README.md). Go Core owns HTTP and
request context and reconciles published settings with native live services.
The retained executor preserves accepted work while connection generations change.

User preferences remain in `users/<user-id>/settings.json`. Authentication and pairing use their [security files](authentication-storage.md);
No source database record or table is removed or updated.

## Saving and validation

The JSON contains the configuration itself, without a wrapper or history schema.
Explicit false, zero, empty strings, and empty arrays remain values. Saving
validates the complete configuration, then atomically replaces `settings.json`
with a private, flushed file using mode `0600`.

Each read validates the canonical file, including known nested field types. MCP
entries require a string name; partial settings and unknown fields are preserved, including across edits.
Unknown fields remain outside the normalized public settings projection.
A previously unobserved missing file means a new configuration. Malformed or unreadable files report an
error, remain untouched by reads, and require explicit repair or a valid save.

A failure before publication preserves the previous configuration. A failure in
the directory flush after publication reports that settings were applied; runtime
reconciliation follows the visible settings, and saving may be retried.

## Shared context and recall invocation

`contextSize` and `memoryContext` belong to `shared/settings.json` and apply to all profiles.
Profile preferences do not override them. The settings API atomically replaces the canonical file.

Core carries observed record and directory identity across owner reconnections.
A previously observed configuration that disappears is unavailable, not a fresh
configuration. Restore its original record/directory to resume pending work.
Conflicting external edits are preserved and reported for review. A valid explicit
canonical replacement can repair malformed records.

User-preference saves use atomic publication, retaining existing file
permissions and authorized symlink targets. A publication whose final flush fails
still triggers reconciliation of visible preferences before reporting the error.
Durability confirmation retries without rewriting the applied configuration.

## Memory

Songya is the long-term memory engine. Its MCP registration selects the store and
its `config.json` configures embeddings. Shared `memoryContext.enabled` controls automatic
recall. See [memory](memory.md).

## Operator integration configuration

After building at its installed path, use `.bin/clara-configure songya [store]`
or `.bin/clara-configure calendar-sync /absolute/path/to/python`. The commands
edit the latest raw settings through the running Go owner, or claim Clara's data
directory for an offline edit. Other fields and server options are preserved.
An uncertain online response is reported without a fallback writer. If the retained Go
execution host is still alive while Core recovers, wait for its owner connection.
Restart Clara after changing integration configuration.

Songya owns retrieval counts, similarity thresholds, searched/returned record types and connection traversal. Clara’s `songyaBaseUrl` selects the HTTP service; `memoryContext` retains only `enabled`.
