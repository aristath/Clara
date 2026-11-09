# M4.3 bundled preparation helpers

Completed in runtime release `c3e9213383d8b047fa4abc47989c99aee4a40ba2`.
Pinned JS/TS predecessor: `90238150cf748e3c5c50f7b480371fa161e9f7e0`.
The qualified source is merged, pushed, built, deployed and verified. M4.4 provider
orchestration and M4.5 queue supervision remain separate, unfinished milestones.

## Ownership

`packages/playbook-runtime/helpers` owns the five retired bundled helper modules'
business logic: image preparation/composition, Krea2 snapshots/settings, video
preparation/composition, reference allocation/roles and identity selection.
The four editable `playbook.js` callers use `run("native:<family>")` through the
existing Core physical-process, checkpoint and cancellation path. The same Core
executable handles `--playbook-helper` before opening application stores or
listeners. Helpers do not create another writer, dispatcher or resource owner.

All filesystem access uses shared storage. JSON property order, numeric spellings
and UTF-16 behavior reuse `storage/jsonvalue`. Existing environment values are
invocation inputs, not additional application configuration. Custom JS preparation
still uses the Go-hosted JavaScript engine; Python and shell remain supported.

Krea recipes select `native:krea2` for preparation and snapshots. Editable schemas,
models, catalogs, presets, strengths, triggers, dimensions, sampling and selected
weight snapshots remain authoritative. Rendering and provider publication keep
their M4.4 owner; queue supervision remains M4.5. Historic saved pipelines retain
their actual source bytes and may still execute their frozen custom JavaScript.

## Customized copies

Reconcile only the known caller/helper integration points after a fresh idle
boundary. Verify before-images and preserve all unrelated bytes/settings. Never
restore the bundled adapter catalog over the user's live catalog or recreate
pruned weights, definitions or generation outputs. Historical artifacts are not
active definitions and must not be rewritten.

## Qualification and release

The original 19 Node captures and their expected stdout/file hashes remain
unchanged. Retired source/sibling bytes are pinned separately in test data, so the
original-source runtime replay remains independent of the native replacement.
Native tests replay those captures, including customized reference helpers, and
compare Krea settings/snapshots and ordering/Unicode edge cases directly with the
original scripts. Existing helper assertions invoke the native utility; actual
assembled workflow checks cover identity, image/video, nested runs, cancellation
and Core replacement without repeated accepted generation.

Parity, isolation, holistic and simplification reviews were repeated until all
four were clear on unchanged tree `94a8f0f9952e21b124fb81f0e2b67fb4d4b72163`.
Main integration was a content-identical fast-forward. Normal Node 24 hooks passed
3,529 application tests (two existing skips), 166 browser tests (one existing skip),
native race/vet/filesystem checks, types, lint, documentation and production build.

## Production release

M4.3 is complete in runtime revision `c3e92133`. Release verification covers
native preparation helpers for image, video, references and identity, canonical
results and console delivery.
