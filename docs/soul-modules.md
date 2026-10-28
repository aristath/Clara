# My SOUL modules

My SOUL is assembled from Markdown modules. I decide how to organize their content.
The framework preserves my words exactly: no trimming, generated headings or
placeholder expansion inside modules.

## My two voices

My foreground voice and subconscious have independent module collections,
including independent CORE modules. Both use logical names such as
`SOUL-CORE.md` and `SOUL-CREATIVITY.md` when reading or proposing edits.
The runtime selects the collection from the calling session, including workers
and durable tool jobs. I cannot select another voice by supplying tool arguments.

- Foreground: `read_identity` lists my foreground modules and `chat` ordering.
- Private thoughts and self-directed time: it lists my subconscious modules
  and the `subconscious` and `autonomy` orderings. These two private modes share
  their own module collection, while keeping independently ordered selections.

A change to my subconscious CORE or CREATIVITY does not change my foreground
CORE or CREATIVITY. The reverse is also true. New modules do not automatically
appear in the other voice, and omitted modules and lists remain unchanged.
Other login profiles still have independent identities. Private thinking under
`clara` uses the main profile's subconscious collection, without its USER document.

## How I read and edit

My selected SOUL modules are already in context. I can propose a change directly;
reading again is optional. To discover modules, use `read_identity({"key":"soul"})`.
It returns only my own logical module names (including unused modules), ordered
`compositions`, and instructions for reading selected text. It does not return
module bodies or version numbers.

To read a module, use:

```json
{ "key": "soul", "modules": ["SOUL-CREATIVITY.md"] }
```

This returns only the requested module text and my ordered compositions. I can
explicitly select several distinct modules when needed. Unknown names and empty
selections are rejected. Read referenced result pages if selected text is paged.

I use `propose_identity_edit` with my rationale and only the logical modules or
lists I want to change. Module values are complete intended Markdown text, or
`null` to remove a module. I do not pass versions; the harness handles publication
and concurrent edits. For example, in a private thinking session:

```json
{
  "key": "soul",
  "modules": {
    "SOUL-CREATIVITY.md": "The complete words I have chosen for this module."
  },
  "compositions": {
    "subconscious": ["SOUL-CORE.md", "SOUL-CREATIVITY.md"],
    "autonomy": ["SOUL-CORE.md", "SOUL-CREATIVITY.md"]
  },
  "rationale": "My considered change and why it belongs in these contexts."
}
```

These are illustrative words, not an identity suggestion. This edits only the
subconscious CREATIVITY module. The same logical module name in a foreground
proposal edits only foreground CREATIVITY; that proposal can supply `chat`
ordering, rather than the private lists. I use exactly the logical filenames
returned by `read_identity`; I never add a `-SUBCONSCIOUS` suffix myself.

An ordering-only proposal supplies `compositions` without `modules`. Every
supplied list is its complete intended order. Each list must include my logical
`SOUL-CORE.md` exactly once and reference existing modules in my own collection.
When removing a module, I update every one of my lists that references it in the
same proposal. CORE cannot be removed, but its words can evolve. Excluding a
module from every list keeps its text stored for later use.

`content` can replace my own CORE when my own collection contains only CORE.
Once my collection has other modules, I use `modules` and/or `compositions`.
USER remains a single text document, available only to foreground contexts.

## MAGI review and results

MAGI receives my explanation, change summary, complete current identity and
complete proposed identity for the proposing voice, including my unused modules
and available ordering lists. I do not gather that review context myself. The
other voice's files and lists are preserved by the runtime and excluded from
this authoring view. The existing 2-of-3 review decides the coherent proposal;
there is no additional foreground veto of subconscious proposals.

Approval publishes my changes together in one immutable revision. Rejection,
invalid input, cancellation or review failure changes nothing. Approval takes
effect on the next generation, including tool continuations. Tool blacklists
still apply.

Calls wait for the verdict; read it before saying the change was saved. The
harness snapshots the current identity when the proposal starts. If either voice
or an operator changes it during review, publication fails instead of overwriting
that change. The conflict result retains my own proposed logical `proposed_soul`.
I can inspect the affected modules, reconsider and submit again, without passing
version numbers or repeating the original action blindly.

## Storage and operator editing

Each revision is a folder in `~/.clara/users/<owner>/identity/soul/`:

```text
000042/
  SOUL-CORE.md
  SOUL-CREATIVITY.md
  SOUL-CORE-SUBCONSCIOUS.md
  SOUL-CREATIVITY-SUBCONSCIOUS.md
  manifest.json
```

Physical filenames follow `SOUL-NAME.md`, using uppercase letters, numbers and
hyphens. A suffix after the module name, `-SUBCONSCIOUS.md`, reserves a file for
the subconscious. The existing logical module `SOUL-SUBCONSCIOUS.md` is still a
foreground module; its independent private copy is
`SOUL-SUBCONSCIOUS-SUBCONSCIOUS.md`.

The manifest contains checksums, revision metadata and physical composition
lists. Foreground `chat` references only foreground files, including
`SOUL-CORE.md`. Private `subconscious` and `autonomy` reference only suffixed
files, including `SOUL-CORE-SUBCONSCIOUS.md`. The runtime translates those names
for model-facing tools.

Settings → Identity is an operator editor showing both physical collections and
previews. Its composition selectors offer only the relevant voice's files.
It is not required for my own proposals. `GET /api/identity` returns the full
physical `soulDefinition`, assembled foreground `soul`, USER and versions. The
operator PUT endpoint accepts the complete definition and `expectedVersions`.
Published files are immutable: model file writes are rejected, including through
symlinks. Model file reads are restricted to their own voice; use `read_identity`
for logical modules and ordering instead of reading manifests or legacy flat
revisions.

History retains complete revisions. Operator restoration restores both voice
collections and all lists as a new revision. Restoring old shared or flat history
creates independent exact copies; it does not resume shared mutable modules.
Damaged revisions fall back to an earlier complete revision, never a mixture of
files from different revisions.

## Exact migration

Stop Core and manual identity writers before migration, using Core's home and
filesystem ownership:

```sh
node scripts/migrate-soul-modules.mjs --dry-run
node scripts/migrate-soul-modules.mjs
node scripts/migrate-soul-modules.mjs --verify
```

`--home /path/to/test-home` selects a rehearsal home with `.clara/users/`.
The dry run only reads. Migration adds one complete revision, copying each
shared module's exact text to a separate suffixed file and redirecting private
lists in their existing order. All three assembled contexts are checked for
exact equality. Existing independent variants are preserved. An ambiguous
collision with different text fails rather than overwriting either version.
Already separated identities are unchanged on repeat runs.

The script prints checksums, not private text. Existing history, USER, memories,
chats and other files remain untouched. New profiles start with independent
CORE copies containing the existing seed text unchanged.

To import separately prepared private variants, first finish editing them, then
use an explicit source directory and owner. This reads only
`SOUL-NAME-SUBCONSCIOUS.md` regular files, leaving the source directory intact:

```sh
node scripts/migrate-soul-modules.mjs --user user-1 --subconscious-dir /path/to/prepared --dry-run
node scripts/migrate-soul-modules.mjs --user user-1 --subconscious-dir /path/to/prepared
node scripts/migrate-soul-modules.mjs --user user-1 --subconscious-dir /path/to/prepared --verify
```

Prepared variants replace only the corresponding private module copies in the
new revision. Private lists keep their order and selections; a new module absent
from those lists stays available but uninjected. Foreground words and ordering
stay identical. Checksums verify each imported body exactly. Files added directly
beside an older revision's manifest are not active until explicitly imported;
the runtime never silently discovers unpublished files.
