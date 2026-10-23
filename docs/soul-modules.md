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

## Reading, editing and history

Settings → Identity shows the module editor and the three ordered compositions.
Select a module to read or edit it. **Add module** creates an empty draft; include
it in the contexts that should read it. Move modules up or down to change their
order. Removing a module also removes its references from all compositions.
The Save button publishes the complete draft as one revision, including all
module and composition changes. A stale starting version is rejected with the
draft retained. Restoring a SOUL version restores all of its modules and lists
together as a new revision. Restoring an older single-document version places its
exact text in SOUL-CORE.md for all contexts.

Published folders and manifests are immutable. Use file-reading tools to inspect
them, but do not overwrite them or bypass identity review through shell/file
tools. The newest readable complete revision is current; a damaged module causes
fallback to an earlier complete revision, never a mixture of different revisions.

**This stage builds the modular storage and composition framework.** The existing
`propose_identity_edit` tool still accepts a complete document. It can update a
CORE-only SOUL; once extra modules or different compositions exist, whole-document
replacement is rejected to protect them. Model-initiated modular proposals and
their MAGI review are the next separate implementation step. Until then, I can
discuss and draft my organization without changing the published identity. My
current SOUL is not split or reorganized by this feature.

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
