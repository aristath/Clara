# Application recovery and ownership audit

M7.6 is complete.
Implementation baseline: `b5a7e7c17628382ee36a317b74185bb40ffb9a40`.
The initial read-only production refresh matched that revision; Core, retained
execution and the independent Image Workbench service were running.

## Ownership and recovery boundaries

This audit follows the current [architecture](architecture.md),
[storage map](storage.md), [API ownership map](go-api-closure-handoff.md) and
[native coverage handoff](go-native-coverage-handoff.md). Historical TS references
are read directly, never executed or retained as another implementation:
`0a099f6d721d214ab79f74bc0721b487dc9f610d` for application lifecycle,
`1787dcc9a2e0ac5e18269c8448b888cb6a6bfd09` for chat/queue,
`d81f4ea985580f22b1db25b169089b6873bca30f` for result publication, and
`7060c695f89bdbfe143c9f084e9a901a92f9f4a9` for playbooks. Later intentional
changes, especially standalone image ownership, supersede those historical paths.

| Boundary                                            | Mutation/execution owner                                                                                        | Interruption, cancellation and unavailable-source behavior                                                                                                                                                                                                                                    |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Application startup, shutdown and rollback          | Core directory claim; native launcher or ordered systemd roles                                                  | Competing startup cannot enter an owned root. Readiness retries independently. Full drain closes new roots while accepted children/publication settle; Core-only replacement preserves execution. Rollback uses compatible code and the original observation handoff.                         |
| Auth, profiles, pairing and service access          | Core's shared auth owner                                                                                        | Prepared writes and positive directory/record observations survive replacement. Missing initialized credentials cannot become default PINs. Grants, expected-user checks and revocation remain backend decisions; notifications/mobile reuse this owner.                                      |
| Settings, identity and instructions/workspace files | Existing settings, identity, instructions and workspace owners in Core                                          | Ordered prepared writes preserve original targets and accepted publication. Lost replies confirm the same result; newer edits survive. Offline operator commands acquire the same application claim.                                                                                          |
| Conversation metadata, content, queues and deletion | Shared conversations writer, native live-run and chat queue owners                                              | Accepted input has stable identity. Clear/deletion capture original runs/jobs, reject late text and await real cleanup. Unavailable sources retain guards and cancellation; reconnect cannot resurrect removed history.                                                                       |
| Jobs, agents, tools, leases and results             | One conversation JobHost; retained physical executor                                                            | Shared leases cover profiles and nested work. Discovery reconciles accepted reservations before resource admission; healthy independent work continues. Original raw results/checkpoints/publication are retained before acknowledgement; detached observation never means a repeated effect. |
| Editable playbooks and runtime records              | Existing playbook writer, one Core queue supervisor, retained Go VM/process owner                               | VM/process/model handles survive Core replacement. Canonical run/step transactions retain exact results through publication repair. Cancellation keeps original run scope; completed admission receipts remain replayable without becoming unfinished writes.                                 |
| Events, todos, calendar and automations             | Existing agenda stores and automation/calendar supervisors                                                      | Pending writes/outbox records and source inventories remain canonical. Remote observation failure is not an empty calendar. Accepted remote writes reconcile before retry; timers quiesce without closing needed callbacks.                                                                   |
| Thinking, follow-ups, compaction, recall and SOUL   | Existing Core runtimes composing conversations/identity; Songya owns memory                                     | Single guarded service lifetimes prevent late startup after shutdown. Accepted model/publication work drains; missing storage remains repairable. Songya owns retrieval and mutation policy, rather than another Clara store.                                                                 |
| Notifications                                       | Conversations sender using the same Core auth owner                                                             | Accepted provider outcomes survive replacement and local acknowledgement failure. Binding/profile/credential outages retain work; controlled Firebase/worker checks cover lost replies and independent profiles.                                                                              |
| Audio, sounds, lighting and phone display           | Existing application owners; retained audio/process/provider lifetimes                                          | Explicit cancellation reaches original handles. Captured audio, speech batches and accepted cues retain outcomes. A disconnected browser/Core detaches; it cannot replay playback or capture. Full drain waits for accepted delivery and streams.                                             |
| Terminal, desktop, MCP and external services        | Native PTY/desktop transport and retained MCP pool; independent services own their resources                    | Input is never replayed. Cleanup uses original process identities. Expiry/revocation closes transports. MCP generation/leases and accepted outcomes retain exact bindings. Service outage does not open a fallback writer or execution backend.                                               |
| Media files, uploads, codecs and deletion           | One media owner; retained physical codecs; canonical deletion intents                                           | Positive source/record observations survive replacement. Slow I/O does not hold catalogue locks. Deletion reconciles references and settles each backend before acknowledgement; damaged progress cannot authorize new cleanup.                                                               |
| Image-app integration                               | Clara owns request checkpoints, permissions, references and publication; image app owns jobs, outputs and links | Stable request IDs recover lost responses without another generation. Accepted edits retain their source identity. Cancellation targets the same job. Publication retains its original service; releasing an attachment link never deletes the app's image.                                   |
| Browser pages, workers and retained drafts          | Browser owns presentation/drafts; Go APIs own authorization and canonical state                                 | Cursor/hello reconnect reattaches to existing work. Stale history replies cannot replace newer state. Worker/network failure retains recoverable drafts/outbox IDs; controls never authorize backend effects.                                                                                 |

All application filesystem mechanics stay in `packages/storage`. There is no
new store, dispatcher, authority, recovery ledger or test/deployment framework.
Independent applications retain their own runtimes, data and service lifetimes.

## Fixes

Five image-boundary gaps were found while tracing the complete recovery flow:

1. Image retention-link deletion bypassed the existing observation-only cleanup
   rule. A damaged canonical intent can no longer authorize a fresh DELETE;
   restoring its original progress permits normal cleanup.
2. A cached successful image receipt bypassed the original-service check used
   during submission/cancellation. It now waits if configuration points at a
   different image application. Restoring the original address reuses the result
   without submitting, linking or displaying it again. A temporarily unavailable
   service still does not discard its saved output.
3. A damaged reference with a local storage key could be treated as a local asset.
   Reference metadata must now satisfy the existing reference identity rules;
   healthy records remain visible and repairing the original record restores
   its image-app ownership. Valid local and app-reference formats are unchanged.
4. Image admission treated temporary HTTP permission, timeout and throttling
   responses as permanent input errors. Only the current API's definite bad-input
   response is terminal; other failures retain the same request ID for recovery.
   Pending status now accurately reports retention without asserting remote
   acceptance. A known cached output awaiting publication uses the existing
   storage-retry classification, rather than becoming an unknown terminal action.
5. Local image lookup by ID returned the ID instead of the existing filesystem
   path expected by editable playbooks. The media source owner now supplies that
   canonical name along with its authorized open handle. The shared helper reuses
   one byte/type/size/dimension validation path for local files and app references.
   Known source outages retain work; explicit cancellation keeps its original
   cause. App-owned pixels remain anonymous in-memory reads, with no local copy.

The operations guide now explicitly requires a format-compatible rollback target
and the same original observation/auth handoff used for forward releases. An older
image executor is not a valid rollback owner for current app-reference state.
No user data is restored or rewritten by this documentation change.

The fixes reuse existing validation, checkpoints and deletion modes. There are
no new persisted fields, configuration options or parallel recovery mechanisms.
Current regression checks use disposable records and controlled HTTP providers.

The old image-workflow suite still exercised the retired recipe/catalog resolver.
It is replaced by eight checks for the current thin helper: exact prompts,
explicit selections and ordering, equivalent numbers/booleans, edits, variation
identity and required inputs. Image-app defaults and adapter/geometry resolution
are not recreated in Clara. The helper fixture remains shared by current video,
reference and identity tests.

## Review, validation and release

The workstation gate passes across the full and affected runs: native filesystem,
race and vet checks across all modules, 291 current unit checks, 84 browser cases
and eight controlled build/update recovery checks. The existing optional Android
case remains inactive. The complete native domain run exposed the local-path
regression; affected native media/source/image/speech/display tests pass after
repair, including the unchanged original assertion and explicit cancellation.
The unit run exposed obsolete resolver assertions; the other 283 checks pass and
the eight current thin-client checks pass in their affected run. Original failed
observations are retained alongside corrected results, without relaxed assertions,
new skips, enlarged deadlines, historical-source execution or live providers.

The source review follows the ownership/recovery map above and current callers,
including private reads, operator commands, startup recovery and cleanup timers.
Actual native boot/process-loss, publication/receipt, source-damage and lease tests
remain the current implementation's coverage; no separate qualification framework
is added. No test suite or qualification workload runs on production.

All four reviews are clear on unchanged integrated tree `c3dfb98ea`.
Normal hooks preserved that tree. Runtime release
`ef4dc6b693eecf291879115908068f00b248c606` is merged, pushed, built from exact
committed source on Clara, deployed and verified. The single final check proved
both running binaries, health, restored admission, native owner/media reads and
all seven served entry assets. Runtime probing stopped when it passed.

Accepted work drained through the original native owners. The original opaque
storage/auth observations and accepted playbook receipts were preserved
and restored before Core startup. No outcome was repaired, replayed or
acknowledged to force idle. Protected settings/workflow files, including
the private image-app client configuration, were preserved. Service templates,
overrides, installed updater and independent services were unchanged,
including Image Workbench, Songya, inference and the independent Pi terminal.
The installer wrote no canonical data and created no deployment backups.

Only the task's merged worktree/branch and unused production build/operators
were removed; other worktrees and unrelated documentation edits were preserved.
The documentation closure is separate from the verified runtime release and
requires no further restart or runtime probes. M7.7 and M7.8 remain separately
tracked; necessary M7.6 fixes and integration are completed here.
