# M4.3 bundled preparation helpers

Pinned JS/TS predecessor: `90238150cf748e3c5c50f7b480371fa161e9f7e0`.
Implementation is in progress; final reviews, normal qualification, integration,
customized-copy reconciliation and deployment remain required.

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

Final same-source parity, isolation, holistic and simplification reviews and the
normal commit gate are pending. Mark the roadmap item complete only after the
qualified source is integrated, pushed, built, deployed and briefly verified, with
task-owned cleanup complete.
