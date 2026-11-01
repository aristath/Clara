# Instructions

Go owns agent and skill discovery, frontmatter, core/overlay selection, skill
editing, disabling, reset, IDs and the five-second discovery cache. Core's
[TypeScript adapters](../../src/lib/server/instructions) retain the public API and
render selected skill blocks using the application's prompt templates.

`coreRoot` is the application's `data` directory; `overlayRoot` is Clara's shared
configuration directory. Callers supply both paths. No environment configuration,
model configuration, profile-specific skill storage or additional data files are
introduced. Existing `agents/*.md` and `skills/<id>/SKILL.md` files remain the
source of truth.

Runtime lists cache paths, not file contents. Management records bypass the cache.
Successful mutations invalidate both agent and skill discovery. Overlay files win
by relative path; direct loads follow authorized links, while recursive discovery
excludes symlinks, matching the predecessor.

All filesystem work uses [storage](../storage). Saves preserve an existing file's
permissions and symlink target and flush contents and the containing directory.
Core retains pending requests, yields during transient failures, and serializes
mutations of each skill through recovery. Retained writes carry shared directory
identities, so an unavailable or replaced store waits for restoration instead of
receiving replayed edits. A repeated save confirms already matching
contents; repeated removal confirms the containing directory. There is no journal,
backup, alternate backend or TypeScript domain fallback. Pending requests survive
native-worker interruption; they are not a persistent queue across a Core crash.

The parser intentionally supports the original limited frontmatter syntax rather
than full YAML. Empty string fields now load as empty text, and the writer quotes
ambiguous string scalars so values such as an empty description, `42` or `true`
round-trip. This repairs the predecessor's rejection of files it had just saved.
Other content, newline, metadata and management-record behavior is preserved.

`testdata/predecessor.json` captures 48 public calls and final file bytes/modes
from TypeScript revision `e85a58ea1be51b684963a3685c3de8b6b7454c27`.
`testdata/frontmatter.json` captures parser behavior from that same revision.
The TypeScript replay explicitly identifies the empty-description correction.
Native and integration tests cover discovery/cache behavior, snapshot isolation,
selection order, links, permissions and actual interrupted-worker recovery.

Build with `npm run instructions:build`; check with `npm run instructions:check`.
The executable uses the existing supervised JSON-line Go bridge. Core keeps HTTP,
authentication, UI and prompt rendering; this package owns instruction records.
