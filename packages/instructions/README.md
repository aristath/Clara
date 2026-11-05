# Instructions

The Go application owns agent and skill discovery, frontmatter, core/overlay
selection, skill editing, disabling/reset, IDs, discovery caching and application
prompt rendering. The remaining [Node adapters](../../src/lib/server/instructions)
request native results for chat, tools and playbooks.

`coreRoot` is the application's `data` directory; `overlayRoot` is Clara's shared
configuration directory. Existing `agents/*.md` and `skills/<id>/SKILL.md` files
remain the source of truth. No additional configuration or data format is needed.

Runtime discovery caches paths for five seconds, then reads current contents.
Management records bypass that cache. Successful mutations invalidate both agent
and skill discovery. Overlay files win by relative path; direct loads follow
permitted links while recursive discovery excludes symlinks.

All filesystem work uses [storage](../storage). Saves preserve file permissions
and symlink targets and flush contents and the containing directory. `Owner`
serializes each skill's mutations through recovery. Retained directory identities
prevent edits landing in a replacement store; unrelated skills remain usable.
Matching completed saves and removals are confirmed without repeating their
mutation. In-flight recovery is application memory, without a journal or index.

The frontmatter parser supports the format Clara uses. Empty descriptions and
quoted ambiguous scalars round-trip. Core renders selected skill blocks from the
configured application prompt templates and preserves optional agent fields.

Run `npm run instructions:check` for native race tests and vet. Core links this
package directly. `testdata/predecessor.json` captures 48 calls and final file
bytes/modes; `testdata/frontmatter.json` captures parser behavior. Native and
application checks cover discovery/cache behavior, snapshots, selection order,
links, permissions, original-root repair and prompt rendering.
