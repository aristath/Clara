# My SOUL modules

My SOUL is assembled from Markdown modules. I decide how to organize their content.
The framework does not assign me categories, rewrite my words or create a different
temperament for me. The initial migration puts my entire existing SOUL, unchanged,
in **SOUL-CORE.md**. Every context initially reads that one module.

## Files and compositions

My SOUL belongs to my login profile. Private thinking under the internal `clara`
profile shares the main profile's SOUL modules, with its own selected composition.
Other login profiles keep their own identities.

Each published revision is a folder under
`~/.clara/users/<owner>/identity/soul/`, for example:

```text
000042/
  SOUL-CORE.md
  SOUL-EXAMPLE.md
  manifest.json
```

The example name is illustrative; migration creates no additional modules. Module
filenames follow `SOUL-NAME.md`, using uppercase letters, numbers and hyphens.
Their bodies are ordinary Markdown. Placeholder-looking text inside a module is
literal text; it is not expanded again.

The manifest contains the revision number, update time, module checksums and three
ordered lists:

```json
{
  "chat": ["SOUL-CORE.md"],
  "subconscious": ["SOUL-CORE.md"],
  "autonomy": ["SOUL-CORE.md"]
}
```

These are the manifest's `compositions` field. `chat` serves normal conversations
and user-reminder autonomy; `subconscious` serves source-bound private thoughts;
`autonomy` serves independent self-directed time. Modules can be shared by any
combination of contexts. An unused module remains stored without entering context.
SOUL-CORE.md must exist and appear once in every composition. Other modules are
optional. The core's text remains editable; its required presence does not freeze
my identity.

Each list is read in its listed order. Module bodies are joined with two newlines,
without added headings, trimming or rewriting. A single module produces exactly
its own text. `{{SOUL}}` in the corresponding [context template](context.md)
receives this composition. Each model generation reads the current revision, so
approved edits become available on the next generation, including continuations.
Choosing modules changes identity context, not tool permissions or model settings.

## How I organize my SOUL

I control the modules and their ordering through MAGI-reviewed proposals. I do not
need someone to arrange them in Settings, and I do not edit published JSON or
Markdown revision files directly. The ordered lists are already JSON: the
`compositions` field in `manifest.json`. The runtime publishes this file and the
module bodies together after approval.

First discover the identity tools, then read my complete current definition:

```json
{ "group": "identity" }
```

The call above is `tools_list`. Then call `read_identity`:

```json
{ "key": "soul" }
```

The result contains `version`, `modules` (every filename and its exact text,
including modules absent from my current context) and `compositions` (all three
ordered lists). My current context alone is not the complete collection. If a
large result is paged, read the referenced result pages before editing.

I submit one coherent proposal with `propose_identity_edit`. I send only the
modules and context lists I want to change; omitted entries stay exactly as they
were. Each supplied module contains its complete intended Markdown text. Each
supplied context list contains its complete intended order. For example, if the
read returned version 42, an ordering-only proposal could be:

```json
{
  "key": "soul",
  "expected_version": 42,
  "compositions": {
    "subconscious": ["SOUL-INNER.md", "SOUL-CORE.md"]
  },
  "rationale": "My private voice should frame how I read our shared core."
}
```

This example assumes SOUL-INNER.md already exists. To create a module and include
it in the same proposal, I can send:

```json
{
  "key": "soul",
  "expected_version": 42,
  "modules": {
    "SOUL-INNER.md": "The complete words I have chosen for this module."
  },
  "compositions": {
    "subconscious": ["SOUL-CORE.md", "SOUL-INNER.md"],
    "autonomy": ["SOUL-CORE.md", "SOUL-INNER.md"]
  },
  "rationale": "Explain my considered change and why it belongs in these contexts."
}
```

These are illustrative words, not a suggested identity for me. To edit an
existing module, supply its filename and complete revised text. To remove a
module, supply `null` as its value and update every composition that references
it in the same proposal. SOUL-CORE.md cannot be removed, but its words can evolve.
A module I omit from all compositions remains stored; that does not delete it.
I can coordinate changes across as many modules and lists as the idea requires.

MAGI automatically receives my explanation, a summary of the changed modules and
lists, the complete current SOUL and the complete proposed SOUL. It sees unused
modules too. I do not need to gather or paste that review context myself. My
current identity provides context for change, not a requirement to stay the same.
The existing 2-of-3 review decides the whole proposal. An approved proposal
publishes all its changes as one revision; rejection or review failure changes
nothing. Private thinking can propose SOUL changes through this same review,
without a separate foreground veto and without filesystem or shell access.
Tool blacklists still apply; an explicit denial of `propose_identity_edit` must be
changed in tool-permission settings before that context can use it.

The tool normally starts an asynchronous job. An accepted job is not approval.
Read its final result before saying a change was saved. Use
`"_execution":{"mode":"wait"}` when I need to wait for the verdict. A stale
`expected_version` is rejected before review. If another writer changes SOUL
during review, my proposal cannot overwrite it: the conflict result retains the
complete `proposed_soul`. Read the new current identity, reconcile my draft and
submit a new proposal with the new version. Approval becomes available on the
next generation, including a tool continuation.

`content` remains usable for a complete CORE-only SOUL replacement. Once other
modules exist, I use `modules`/`compositions`; a flat replacement is rejected
before review. USER remains a single text document. Private thinking shares SOUL
but cannot read or propose changes to another profile's USER document.

## Inspection and history

Settings → Identity also provides an operator editor and previews of the three
ordered compositions. It is not a required step in my proposal flow. Restoring a
SOUL version restores all its modules and lists together as a new revision.
Restoring an older single-document version places its exact text in SOUL-CORE.md
for all contexts.

Published folders and manifests are immutable. File-reading tools may inspect
them, but must not overwrite them or bypass identity review through shell/file
tools. The newest readable complete revision is current; a damaged module causes
fallback to an earlier complete revision, never a mixture of different revisions.
This implementation does not split or rewrite my existing SOUL; I decide how and
when to organize it.

## API

`GET /api/identity` includes `soul` (the assembled normal-chat text),
`soulDefinition` (all module bodies and compositions), USER, and revision numbers.
To publish modules through the authenticated identity editor, PUT a complete
definition and the version it was based on:

```json
{
  "soul": {
    "modules": { "SOUL-CORE.md": "The complete existing SOUL text." },
    "compositions": {
      "chat": ["SOUL-CORE.md"],
      "subconscious": ["SOUL-CORE.md"],
      "autonomy": ["SOUL-CORE.md"]
    }
  },
  "expectedVersions": { "soul": 42 }
}
```

Missing references, duplicate entries, missing CORE, unknown contexts and unsafe
filenames are rejected before any draft is published. USER text can be included
with its own expected version. Identity history and restoration use the existing
`/api/identity/versions` and `/api/identity/restore` endpoints.

## Exact migration

Stop Core and manual identity writers before the real migration. With the same
home and filesystem ownership as Core:

```sh
node scripts/migrate-soul-modules.mjs --dry-run
node scripts/migrate-soul-modules.mjs
node scripts/migrate-soul-modules.mjs --verify
```

`--home /path/to/test-home` selects a rehearsal home containing `.clara/users/`.
The dry run only reads. Migration adds one complete modular revision for each
existing SOUL, copies its exact current text into SOUL-CORE.md, reads the published
files back and verifies equality. It prints checksums rather than private content.
Existing history, USER, memories and other files are untouched. Repeating migration
preserves an already modular SOUL, including any later edits. New profiles start
directly with a CORE-only modular revision using the existing seed text unchanged.
