# Device settings

Operator reference for persistence and recovery. For current usage see [configuration](configuration.md).

Device-wide settings live in `~/.clara/shared/settings.json`: model endpoints and
credentials, reasoning levels, audio settings, MCP servers, tool permissions,
autonomy, memory backend configuration, and SOUL-update preferences. The root is
derived from Core's home, not its workspace. The existing settings editor, tools,
background services, manual SOUL-update script, and phone bridge all use the same
settings loader. Device settings use the shared JSON record, owned by the
[Go settings package](../packages/settings/README.md). TypeScript retains HTTP
handling, request context and live-service reconciliation.

User preferences remain in `users/<user-id>/settings.json`. Authentication and pairing use their [security files](authentication-storage.md);
No source database record or table is removed or updated.

## Saving and validation

The JSON contains the configuration itself, without a wrapper or history schema.
Explicit false, zero, empty strings, and empty arrays remain values. Saving
validates the complete configuration, then atomically replaces `settings.json`
with a private, flushed file using mode `0600`.

Each read validates the canonical file, including known nested field types. MCP
entries require a string name; partial settings and unknown fields are preserved, including across edits.
Unknown fields remain outside the normalized public settings projection. Explicit
saves still remove the retired splitting/consolidation memory prompts.
A missing file means a new configuration. Malformed or unreadable files report an
error, remain untouched by reads, and require explicit repair or a valid save.

A failure before publication preserves the previous configuration. A failure in
the directory flush after publication reports that settings were applied; runtime
reconciliation follows the visible settings, and saving may be retried.

## Shared context and recall policy

`contextSize` and `memoryContext` belong to `shared/settings.json` and apply to all profiles.
Profile preferences do not override them. The settings API atomically replaces the canonical file.

Core carries observed record and directory identity across native worker restarts.
A previously observed configuration that disappears is unavailable, not a fresh
configuration. Restore its original record/directory to resume pending work.
Conflicting external edits are preserved and reported for review. A valid explicit
canonical replacement can repair malformed records.

User-preference saves now use atomic publication too, retaining existing file
permissions and authorized symlink targets. A publication whose final flush fails
still triggers reconciliation of visible preferences before reporting the error.
Durability confirmation retries without rewriting the applied configuration.

## Active memory engine

`memoryEngine` is a shared device setting. Absent or `"songya"` selects Songya;
only `"legacy"` re-enables the retained engine. Restart Core after changing it.
Unrelated settings saves preserve the selection. Songya uses the registered MCP
store’s `config.json` for query and record embeddings; `memoryStore` retains the
legacy configuration for rollback and shared embedding consumers. See [memory](memory.md).
