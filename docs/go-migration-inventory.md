# Application languages and ownership

The application migration to Go is complete. Go Core
owns Clara's application policy, authorization, persisted contracts, APIs,
background services and canonical publication. Its retained Go executor owns
physical handles and accepted results across Core replacement. Go serves the
native web interface. There is no Node application listener, fallback dispatcher
or TypeScript domain writer.

This is the current inventory, not the original migration plan. The
[roadmap](go-migration-roadmap.md) tracks remaining work and dated release proof;
[architecture](architecture.md) describes application composition. The original
M0.2 file census and responsibility map remain available in Git at
`71c81a20b2c9976cf43da2196ff2eefc407c5a02:docs/go-migration-inventory.md`.
Those removed paths are historical evidence, not current entry points.

## Current first-party JavaScript and TypeScript

| Location                                                                                                                             | Actual role and boundary                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/clara-ui/*.js`, `apps/clara-ui/src/**/*.js`, inline page/component scripts                                                     | Browser transport, rendering, forms, drafts, focus, scrolling, playback and interaction. Go decides permissions, defaults and canonical state.                                                                                   |
| `apps/clara-ui/notification-worker.js`                                                                                               | Bundled browser service worker for optional notifications. It has no server process or independent conversation store.                                                                                                           |
| `apps/clara-ui/**/*.d.ts`, fixture `.d.mts` files                                                                                    | Passive declarations for browser/test clients. They execute no application policy.                                                                                                                                               |
| `data/playbooks/**/*.js`                                                                                                             | Editable workflows and helper entry points evaluated by the existing native JavaScript runtime. Core authorizes their calls; the retained executor preserves physical work. These are a supported product capability.            |
| `scripts/ui-assets.mjs`                                                                                                              | Vite asset building/watching. Go serves the resulting assets; this script is not a production application server.                                                                                                                |
| `scripts/check-go*.mjs`, `scripts/docs.mjs`                                                                                          | Workstation checks and static documentation generation. They do not own application stores.                                                                                                                                      |
| `scripts/eval-playbook.mjs`                                                                                                          | Explicit operator validation client using the authenticated Go API. It validates definitions without executing their steps.                                                                                                      |
| `apps/clara-ui/scripts/*.mjs`, `*.test.ts`, `*.e2e.ts`, `tests/**`, retained `src/**` TS fixtures/tests and browser reexports/codecs | Controlled provider/native fixtures, passive wire encoding, unit checks and browser acceptance. Node remains test-driver tooling outside the disposable native application. No production timers or domain adapters remain here. |
| `packages/mcp-client/testdata/server.mjs`, `packages/core/domains/testdata/custom-leds.js`                                           | Controlled MCP peer and customized-workflow fixture for native tests, not shipped application owners.                                                                                                                            |
| Root JS/TS configuration                                                                                                             | ESLint, Vitest, Vite and TypeScript tooling configuration.                                                                                                                                                                       |

The UI uses ordinary HTML, inline styles, Alpine and Web Components. Necessary
third-party browser libraries retain their rendering/editor/transport roles.
`packages/clara-shared`, the React workspace, Node application entry, worker
bridges and duplicated TS domain/execution facades are removed. Their names in
dated handoffs do not imply a retained backend.

Use `git ls-files` to inspect the current source list; generated bundles and
`node_modules` are build artifacts, not additional first-party authorities.
Browser declarations and adapters must follow the existing Go API rather than
become another settings, permission or persisted-contract owner.

## Native owners and entry points

| Boundary                                       | Existing owner / entry                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public application and lifecycle               | [Core](../packages/core/README.md), `.bin/core`; `.bin/core --run` supervises Core and retained execution locally. Production uses the two [service units](operations.md#service-ownership-and-boot).                                                                           |
| Authentication and profiles                    | [Auth](../packages/auth/README.md), composed once in Core; signed cookies, device identities and service credentials keep their distinct admission rules.                                                                                                                       |
| Settings, identity, instructions and files     | [Settings](../packages/settings/README.md), [identity](../packages/identity/README.md), [instructions](../packages/instructions/README.md), [workspace](../packages/workspace-files/README.md); shared filesystem mechanics belong to [storage](../packages/storage/README.md). |
| Conversations, queues, live runs and jobs      | [Conversations](../packages/conversations/README.md), Core chat/tool runtime and retained executor. Existing receipts/checkpoints retain outcomes; no second queue service or job ledger.                                                                                       |
| Model context, response interpretation and MCP | [Chat context](../packages/chat-context/README.md), [responses](../packages/llm-response/README.md), [MCP](../packages/mcp-client); Core composes policy and retained provider handles.                                                                                         |
| Events, todos, calendars and automations       | [Agenda](../packages/agenda/agenda.go), [calendar](../packages/calendar/README.md), [todos](../packages/todos/README.md), [automations](../packages/automations/README.md); one writer and scheduler per owned store/resource.                                                  |
| Playbook definitions, queue and execution      | [Playbook runtime](../packages/playbook-runtime/README.md), Core definition/queue owners and the retained native runtime writer. Editable JavaScript executes in Goja, without Node.                                                                                            |
| Media, audio, lighting and physical processes  | [Media](../packages/media/README.md), [audio](../packages/audio-transcription/README.md), [lighting](../packages/lighting/README.md), [process runtime](../packages/process-runtime/README.md), composed by native Core/execution.                                              |
| Telemetry and cooking                          | [System telemetry](../packages/system-telemetry), [Epicure](../packages/epicure/README.md); direct native application calls.                                                                                                                                                    |
| Operator commands                              | `.bin/clara-soul`, `.bin/clara-configure`; use the existing running owner. Offline configuration requires the application claim and no surviving executor. Lost online replies never enable a fallback writer.                                                                  |
| Stateless/offline utilities                    | `.bin/calendar`, `.bin/playbook-runtime`, audio transcription utility. Current validation/operator callers retain their actual roles; never open a second runtime writer against a live application store.                                                                      |

The [API inventory](api-routes.md) and [tool catalogue](tool-catalog.md) enumerate
current methods and schemas. The [API owner/caller map](go-api-closure-handoff.md)
and [recovery map](go-recovery-audit-handoff.md) trace their integrated boundaries.

## Deliberate external and platform boundaries

- [Image Workbench](images.md) owns image models, presets, resolution, accepted
  jobs, output files and retention links. Clara owns permissions, stable request
  identity, checkpoints, authenticated references and attachment publication.
  Releasing a Clara link does not delete the app's original image.
- [Songya](markdown-memory-engine.md) owns long-term memory, retrieval policy and
  its store. Clara uses its HTTP/MCP interfaces and the pinned native utilities;
  it does not maintain a second memory store or retrieval policy.
- Inference, ASR/TTS, video, browser search, third-party MCP servers and the
  [Rust URL summarizer](../apps/url-summarizer/README.md) retain their independent
  processes, languages and storage. Their outages must not start a fallback
  Clara writer or repeat an accepted effect.
- The [Android wrapper](../apps/clara-app/README.md) keeps Kotlin platform
  authentication, lifecycle, notifications and selected-file handoffs. Its pages
  come from the same Go-served interface; no phone data mirror or Pipe protocol
  remains. The [dedicated display](phone-display.md) is a separate device service.
- The separately installed Pi terminal and other independent interfaces retain
  their own service lifetimes. Clara's migration does not authorize replacing them.

## Build, checks and recovery

`bash scripts/build.sh native` builds native production artifacts without Node/npm.
`bash scripts/build.sh all` additionally builds browser assets using Node/npm/Vite.
`bash scripts/build.sh install /completed/checkout` installs completed artifacts.
`.bin/core --run` starts the built application without a build toolchain. The
existing toolbox still supplies physical utilities and native runtime libraries.
See [development](development.md) for dependencies and checks.

Tests use controlled providers and disposable data. Historical-source execution,
migration replay suites and frozen old-output inventories are not current gates.
Native race/recovery checks and retained browser checks cover actual behavior.

Releases follow [operations](operations.md): drain accepted work under its original
owners, carry original observations/results to the replacement, preserve independent
services and activate only one dispatcher. Unknown outcomes remain unresolved;
publication repair must not submit another effect. A rollback requires compatible
code and the same handoff, never older user data.

## M7.7 documentation closure

Source baseline: `71c81a20b2c9976cf43da2196ff2eefc407c5a02`. The review compares
current Go callers with relevant TS sources at `0a099f6d` (settings/identity and
follow-up behavior), `938f8a3a` (conversation/tool facades) and `7060c695`
(playbook admission/cancellation), accounting for subsequent completed cutovers.
Historical sources are read directly, never executed or retained as another runtime.

Current guides replace stale Node/React/phone-sync ownership claims and removed
fixture paths. This inventory replaces the retired-path census without duplicating
it in another document. Architecture, configuration, API declarations, native
JavaScript authoring, Android and media deletion guidance now describe the actual
owners. Historical release observations remain dated. Review/check/release evidence
is recorded in the roadmap; the final M7.8 closure is below.

M7.7 is complete. Documentation release `3b9d05c6c` is integrated, pushed, deployed
and verified. The unchanged candidate passed all four reviews, documentation
generation/checking, changed-link checks, the existing native documentation-tool
race check and normal hooks. No runtime code, dependency or persisted contract
changed. The single live proof read seven updated guides through `list_docs` and
`read_doc`, and verified exact artifacts, health, restored admission and seven
served assets. Original observations, accepted receipts and protected
settings/workflow files were preserved; independent services and overrides were
unchanged. Only this task's merged worktree/branch and production build/operators
were removed.
This completion record is separate from the verified release and requires no
additional restart or runtime probes. At that release M7.8 remained open; its
completed final review follows.

## Final assembled application review

M7.8 reviews the assembled native application against the existing API/caller,
coverage and recovery maps above. Source baseline: `d3dee35be`. Relevant TS
references remain `0a099f6d` (lifecycle), `938f8a3a` (facades), `1787dcc9`
(chat/queue), `d81f4ea9` (result publication) and `7060c695` (playbooks).
The TS UI predecessor `8992fa59` also retains paged reading-position behavior.
Later intentional native UI and image-app ownership supersede their retired paths.

The final script-helper cleanup removes construction of an unused Node command.
The existing preparation owner resolves the helper path and selects Python/shell;
Core passes that prepared path directly to its retained native JavaScript utility.
Environment overrides, working directories, timeout, cancellation and receipts
keep their existing owners and contracts. JavaScript helpers require no Node
launcher, and no parallel execution route is added.

Validation uses the existing full workstation gate and isolated production-launcher
acceptance, with controlled providers and Node/npm hidden from the application.
Release and completion evidence belong in the roadmap after verification.

The final browser review also removes the initial-history callback's unconditional
scroll override. The existing `followLatest` flag remains the sole scroll-follow
decision, so a delayed first snapshot cannot override a reader who has loaded
older messages. Paging, drafts and canonical history keep their existing contracts.

M7.8 and the migration are complete. Final runtime release `0fe4c7b2a` is
integrated, pushed, deployed and verified. All four reviews are clear on unchanged
integrated tree `8bd28334b`. Full native filesystem/race/vet and 281 unit checks
pass; full/affected browser runs cover all 84 current cases. The original paging
failure is retained alongside all 29 passing chat cases after repair; no assertions
or deadlines changed. The existing optional Android case remains inactive.
The refreshed coverage map has 83 groups and 315 current check paths; image-app
checks replace the intentionally retired Clara catalog checks. Eight controlled
build/update checks and normal hooks pass.

The actual native launcher acceptance hides Node/npm and the operator home,
exercises native tools, one playbook effect, Core loss, drafts/reconnect, uploads,
profile isolation and shutdown with controlled providers. Production runs no
test/qualification workloads. One final verification proves exact running artifacts,
health, restored admission, native owner/documentation reads, the changed paging
template and all seven served assets. Runtime probing stopped when it passed.

Original storage/auth observations and accepted receipts were handed over
before Core startup. Protected settings/workflow files, overrides, updater
and independent services were preserved. The installer wrote no canonical data
and created no deployment backups. Only the task's merged worktree/branch and
unused production build/operators were removed. Unrelated edits remain untouched. This later completion record is metadata,
separate from the verified running revision `0fe4c7b2a`; it requires no additional
restart or runtime probes.
