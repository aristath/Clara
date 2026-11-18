# Native Songya application integration

M5.4 is complete. Runtime `02b05eafb55e7ca58b8a9f0e04355fe200cc6767` was
pushed, built and verified on `clara.local` on 2026-11-11. The TS reference is
`db6c045f579368d20df7d2612392e6134f8eb38e`. The
[roadmap](go-migration-roadmap.md#m5--move-the-remaining-services-and-device-integrations)
tracks ownership and completion.

## Owners and callers

- [Memory application](../packages/core/domains/memory.go) composes settings,
  Songya's existing read-only query protocol and retained native MCP execution.
- [HTTP](../packages/core/domains/memory_http.go) owns catalogue browsing, record
  reading/creation/editing, configuration, statistics and session-context inspection
  and preparation. Common Core middleware owns authentication and profile context.
- [Recall](../packages/core/domains/context_recall.go) retains source-bound evidence,
  updates and withdrawals through outages. Songya owns retrieval, ranking,
  traversal and embeddings; Clara does not duplicate them.
- [Warming](../packages/core/domains/chat_warm.go) coalesces automatic preparation.
  Native application startup, conversation opens and canonical finalization own
  its lifecycle, including private thought publication. Full background quiescence
  stops admissions and waits for warming; Core detach preserves retained work.
- [Execution](../packages/core/domains/execution_provider.go) owns accepted physical
  MCP calls. Memory editor writes use the existing public continuation driver and
  MCP pool, alongside agent tools, without another store or invocation authority.

The TS Songya client, memory/context HTTP handlers, recall startup/shutdown relay
and finalized-message observer are removed. Session-change notifications still
serve existing voice and activity consumers. The unused TS context-preview wrapper
and its forwarding-only tests are removed; actual context assertions exercise Go.

## Contracts and recovery

Ordinary catalogue browsing and statistics select the current user and shared Clara
records. Explicit owner/all filters and source-based record lookup remain supported.
Editor writes preserve the original Idempotency-Key, structured result and explicit
record owner; caller classification comes from the authenticated profile.

An admitted write freezes its selected MCP generation and arguments before the
effect. The existing execution owner retains its physical result until the
continuation has saved the outcome. Lost preparation or cleanup replies resume the
saved frame without another write. Core process loss reattaches to the same physical
invocation. Execution-owner replacement preserves a known result; an unconfirmed
outcome is reported without automatically resubmitting it.

Catalogue queries retain cancellation, a one-minute process timeout and a 64 MiB
output safeguard through shared process execution. Incomplete reads retain
diagnostics instead of treating unavailable records as an authoritative absence.
There is no TS write fallback.

Saved and previewed prompts require the owning unlocked public conversation.
Token-only inspection omits prompt contents; preparation returns only `ok`.
Responses use `no-store`. Existing agent selection, temperature normalization and
template error statuses remain intact. CONTEXT files control insertion points and
formats; this migration changes no prompts, memory schemas, records or settings.

Image-to-text inspection also uses the current template's image placeholder;
it no longer reads a retired LLM string. Current context tests declare recovery,
recall and runtime slots explicitly and check structured provenance and retrieval
references. Discovery checks follow the schemas actually exposed in each request.

The retired memory engine and maintenance scheduler remain retired. Independent
Songya deployments and customized workflows remain outside Clara's release scope.

## Validation and release

Controlled workstation checks cover real native memory HTTP/MCP calls, caller
classification, original request keys, structured results, context privacy and
selectors, count-only responses, invalid templates and read-only preparation.
Existing Songya browsing, enrichment, provenance, source-binding, partial-response
and context assertions exercise current owners. Native finalization checks include
live runs, mutations and initial private thoughts.

An actual Core process-loss check runs with Node unavailable, holds an accepted MCP
write in the surviving execution process, kills Core and verifies replacement
cleanup with exactly one backend invocation. Separate checks cover a lost cleanup
reply and execution-owner replacement with known and unknown outcomes.

No test uses live inference or production memory mutations. Native race/vet checks,
2,809 application checks and 166 browser checks passed across the full gate and
affected corrections. The existing single browser skip is unchanged. Qualification
found an undeclared recollection slot, stale context wording/retrieval assertions,
the retired image-placeholder lookup and a browser fixture sharing selection
storage with an unrelated refreshing tab. Corrections retained substantive source,
privacy, permissions, recovery and queue assertions without increasing deadlines.
The affected browser file passed all 29 checks after isolating that scenario's
authenticated storage. Passing suites were not repeated for deployment.

All four reviews were clear on unchanged integrated tree `817e19cc`. Normal commit
hooks passed formatting, lint, documentation, types and production builds.

The production handoff preserved accepted work, original opaque observations,
authentication and calendar guards before Core startup. Existing workflows,
prompts, settings, service overrides and independent services were preserved.

One brief verification passed loaded Core/execution artifact hashes, service health,
open chat admission through ordinary HTTP 400 validation, memory configuration,
statistics, catalogue and record reads, saved-context access with `no-store`, and
served asset hashes. It performed no memory writes or inference. Runtime probing
stopped after success.

Remaining speech/device services and later roadmap items stay outside this release.
