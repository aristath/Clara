# Documentation maintenance

Current guides explain implementation contracts; product documents describe
requirements; dated evidence records only the tested checkpoint. Keep those
roles explicit so a proposal or old green gate cannot masquerade as live state.
Clara reads these files through `list_docs` and `read_doc`. Write feature guides
for a model using the capability as well as for a person administering it:
state when to use it, exact callable names and argument formats, required values,
defaults, valid options, how to interpret results, and what to do next. Separate
operator migration/setup commands from routine tool use. Mark placeholders and
incomplete patterns explicitly; complete examples must actually parse and validate.

## Update alongside implementation

1. Find the source owner in [architecture](architecture.md) and [storage](storage.md).
2. Update the relevant behavior guide when changing persistence, API shape,
   settings/defaults, tool discovery/arguments, failure/recovery, client behavior,
   or service startup. Include source links for concrete contracts.
3. Update all clients/feature guides affected by a shared contract. Android
   assistant speech, uploaded-recording ASR, and host live listening are separate paths.
4. Add new documents to [docs/README.md](README.md). Keep historical material
   indexed in [history](history/README.md), with clear supersession links.
   Original paths may remain stable for existing references.
5. Regenerate/check inventories, then run formatting and the change's required gate.

## Reproducible checks

```sh
npm run docs:generate
npm run docs:check
```

[scripts/docs.mjs](../scripts/docs.mjs) statically reads exported HTTP handlers,
registry imports/categories, native tool declarations, contextual definitions,
Himalaya's manifest, model-facing description keys, and Pipe operation declarations. It generates
[api-routes.md](api-routes.md), [tool-catalog.md](tool-catalog.md), and
[pipe-methods.md](pipe-methods.md).
It does not initialize Clara, open databases, connect MCPs, or call inference.

The checker verifies generated inventory parity, local Markdown links/anchors,
closed code fences, and navigation coverage for every Markdown document under
`docs/`, plus root entry points, the Android product/README, the URL summarizer
README, shared-package READMEs, and the Pipe spec. The pre-commit hook runs it when relevant files change.
A new dynamically constructed tool shape must extend the extractor deliberately;
missing categories/descriptions fail rather than silently becoming an invented schema.

Generated inventories list methods/names and source links. They are not generated
request schemas or proof of behavioral correctness. Source/code review remains
necessary for defaults, authority, cancellation, privacy, context budgeting,
durability, and operational claims. External-link availability is not checked.
For an authoring format, additionally run its documented complete examples through
the actual parser/validator. Check script and JavaScript examples with the intended
runtime, and use isolated fixtures or mocked dependencies when executing examples.
Passing link checks alone cannot establish that a model can follow a guide.

## Evidence discipline

Use named source files and dated verification for live model/service claims.
Record exact build SHA, artifact digest/device when relevant, and distinguish
unit/emulator acceptance from current production/physical-phone acceptance.
Do not keep old test counts or APK hashes under a heading claiming current status.
Retain historical evidence without rewriting it as a new verification result.

Don't commit credentials, pairing QR payloads, personal transcripts, settings
secrets, or raw diagnostics. User-created audits and model instruction assets
are separate artifacts; don't overwrite them to tidy documentation.

## Coverage map

- Runtime/developer/operator: architecture, storage, development, configuration, operations.
- Conversation: chat, queue, agents, skills, identity, LLM strings, path expansion.
- Personal data: events/todos, automations, memory, notifications, autonomy, heartbeat.
- Integrations: tools/catalog, API/routes, Pipe, URL summarizer, images, voice, breathing, email, cooking.
- Android: product contract/goals, traceability, permissions, assistant, providers,
  commands, attachments/capture/recording/folders, and phone data architecture.

The index is the complete navigation map; adding an unlinked document fails the checker.
