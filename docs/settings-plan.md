# Clara settings plan

Status: implemented. This document records the agreed scope and verification requirements.

## Scope and boundaries

Build one Settings entry with sub-pages by area of concern. Ordinary users see
their own settings; administrator sections and operations require administrator
authorization on the server as well as in the UI.

Use the current Clara/Pi implementation and existing companion apps. Do not
restore legacy mechanisms, introduce a new configuration framework, or fork
third-party extensions. Existing user data stays in its established profile
folder. Keep the existing `legacy/` application outside this implementation.

Layout decisions have been delegated: use conservative, logical groupings and
simple navigation. Filter pages and controls by role; do not create empty pages
for settings a user cannot change.

Use proper code editors for JSON, Markdown and JS/TS. Reuse the existing
CodeMirror approach from the legacy frontend where practical, without importing
its settings mechanisms. Use appropriate language modes for Advanced JSON,
SOUL/module content and task source. Ordinary fields, toggles and selectors stay
ordinary form controls. Do not introduce a new UI framework for this work.

## Pages

### General

- Administrator: shared household timezone, using `pi-message-time`'s existing
  timezone configuration. Preserve the agreed timestamp format and delivery.
- Administrator: default behaviour when sending a message during an active run.
  The initial default is to queue the message until the run finishes.
- Per queued message: Send now and Edit icons, revealed on hover or click.
- Send now uses Pi's native steering: delivery after the current assistant turn
  and its tool calls, before the whole run has necessarily finished.
- There is no per-user delivery-mode setting and no custom interruption engine.

Thinking and tool-call presentation are shared UI behaviour, not additional
settings: show them while active, collapse them on completion, and use compact
sizing with minimal padding and margins. Completed blocks remain expandable.

### Model

- Administrator: choose the one shared model used by Clara's users.
- Each user: choose their own thinking level from the selected model's supported
  levels, using Pi's native capabilities.
- Administrator: normal controls for native model-request retry limits and delays.
- Model/provider connection configuration remains in Advanced JSON.

Per-user configuration or restored sessions must not silently select a different
model. Background inference and delegation must respect the shared-model
decision as well. Do not add separate compaction/subconscious model selectors.

#### Context and compaction

- Administrator-only, shared configuration.
- Use Pi's default context-management and compaction implementation.
- Expose its native compaction controls; use native defaults until changed.
- Keep less common native options available through Advanced JSON.

Do not recreate the old rolling-history percentage, message-summary engine,
custom token estimator, compaction-prompt machinery, or context-template
override system.

### SOUL

- Each user edits their own existing `SOUL.md`.
- All modules, personal background and preferences remain in that same file.
- Show a module list and editor with name, description, Always load and text.
- Support adding, removing and reordering modules within the file.
- Use the current package's module format and parser. Preserve unrelated text.
- Keep the existing consent requirements for Clara's own SOUL edits.

No separate USER document, SOUL versions, history, restore mechanism, or
multi-file module storage. Move the current account-page SOUL editing entry into
Settings instead of creating a second independent editing flow.

### Memory and presence

#### Presence

- Administrator-only, global count of presence entries included in context.
- Use the existing `pi-presence` option and preserve its injection behaviour.
- Presence entry management remains in Inner life, not in Settings.

#### Memory

- Administrator-only, global automatic-recall switch.
- Turning automatic recall off leaves direct memory tools available.
- Administrator-only link to Songya's own retrieval-settings UI.
- Result counts, relevance thresholds and other retrieval tuning stay in Songya.
- Preserve per-user stores, ownership and the current native Songya integration.

### Images

- Each user: default character from the administrator-managed Workbench catalogue.
- Administrator: normal control for Pi's automatic input-image resizing. Saved
  original files remain intact.
- Administrator-only link to Workbench's existing management UI for models,
  adapters, characters and presets.
- Workbench connections, credentials and storage configuration remain in Advanced.

Do not duplicate catalogue editors, change the image/video generation pipelines,
or copy media merely to read or display it.

### Audio

- Administrator-only. The audio extension stays disabled for other users.
- Reuse the current standalone audio app for speakers, microphones, speech,
  breathing and listening controls. Do not rebuild its engines.
- Voice input goes to the administrator's currently viewed chat.
- Provide the administrator-controlled Automatically play generated speech switch.
  Use the app's existing generate versus generate-and-play operations; this does
  not mean automatically speaking every ordinary text reply.
- Administrator-only link to the audio app's existing sound-library editor.
  Recordings and presets are managed there, not in a duplicated Clara editor.
- Connections and backend configuration remain in Advanced JSON.

The standalone audio app exists, but no audio Pi extension was found in the
current installed package/extension lists during this review. The implementation
must complete the necessary integration for these controls to work; it must not
present static settings as a working integration. Use the existing app APIs and
current-chat listening/focus mechanism.

### Subconscious

- Administrator-only settings and task editor.
- The editor lives here, not alongside the Inner life inspector.
- Add, remove and edit existing JS/TS task files in the owning user's `tasks/`.
- Show the owner so tasks continue to use that user's SOUL, files and permissions.
- Schedule form: numeric input plus seconds, minutes, hours, days, weeks or months.
  Preserve the current scheduler's calendar-month semantics.
- Task type selector: Deterministic or Inference.
- For inference: Fresh session or Continue session selector.
- Provide the task source editor and keep the task file as the source of truth.
  Form controls edit its existing headers, not a second schedule database.

Retain the single shared scheduler, one task at a time, and foreground-chat
priority. Do not install sample tasks or run inference to validate a task edit.
Use the native task parser and retain the current runtime's scheduling behaviour.

The current package has chat-triggered reflections and scheduled tasks, not the
legacy idle/autonomy timers. Do not restore those timers, generic/user autonomy
lanes, or the old event-rule mechanism. Existing runtime housekeeping options
remain native configuration rather than becoming invented autonomy controls.

### Tools

- Administrator manages MCP connections and each user's permissions.
- Separate permissions for chats and subconscious work.
- Explicit permission overrides plus a default Allow/Deny for unspecified tools,
  separately for each user and context.
- One global Exposed/Discoverable switch per MCP tool, separate from permissions.
- Use Pi's existing tool registration, discovery and MCP facilities.
- Preserve regular-user filesystem restrictions and administrator-only extension
  installation. Configuration changes must not bypass these rules.

The earlier decision to manage MCP connections here remains. Adapter-specific
lifecycle, imports and other third-party options do not receive dedicated forms.
Do not bring back the tool-intent guard or its trigger-phrase settings.

### Modules

- Administrator-only global enable/disable controls for maintained Clara modules.
- Apply the existing lifecycle behaviour and preserve data when disabling modules.
- Disabling subconscious stops both its reflections and scheduled tasks.
- Audio is an explicit access exception: enabled only for the administrator.
- Third-party extension registration and activation stay in native Pi configuration
  under the later decision against third-party UI options.

Scratchpad, notebooks and session archive have no additional configuration in
their current packages, so they do not need separate settings forms.

### Advanced

Administrator-only generic JSON editing for:

- Clara application configuration.
- Pi's shared configuration/defaults.
- Each user's Pi settings.
- Existing native third-party configuration files, as agreed.

Leave service addresses/credentials, provider cache warming, connection transport
and timeouts here. Other native Pi settings remain editable here without adding
dedicated controls that have not been requested. This includes terminal-only
preferences, branch-summary options, thinking-budget overrides and resource paths.

Preserve upstream configuration formats and credential handling. Do not create
per-extension configuration pages or a replacement configuration system.

## Current package coverage

| Maintained package | Planned treatment |
| --- | --- |
| `pi-modular-soul` | Single-file SOUL editor and native module metadata; existing profile binding |
| `pi-presence` | Global context-entry count; existing journal management in Inner life |
| `pi-message-time` | Shared timezone; current timestamp format unchanged |
| `pi-songya` | Global recall toggle, existing tools and stores, link to retrieval settings |
| `pi-image-workbench` | Per-user default character, existing image/video tools, Workbench link |
| `pi-subconscious` | Existing task-file editor and scheduler; tools configured under Tools |
| `pi-scratchpad` | Module activation; no new settings schema |
| `pi-notebooks` | Module activation; no new settings schema |
| `pi-session-archive` | Module activation; retain existing chat actions |
| `pi-clara-ui` | Module activation; terminal preferences stay in native Pi configuration |

All installed third-party extensions follow the same no-dedicated-UI policy:
`pi-web-access`, `pi-mcp-adapter`, `pi-subagents`, `pi-lens`,
`rpiv-ask-user-question`, `pi-intercom`, `pi-prompt-template-model` and `pi-goal`.
Their search, delegation, continuation, communication, language-tool and template
options remain in their existing configuration. Do not modify or fork them for
this work.

## Old UI coverage

| Old area | Decision |
| --- | --- |
| Runtime: model/reasoning | One shared model, personal native thinking level; connection details in Advanced |
| Runtime: context/workspace/heartbeat | Native Pi context; established per-user cwd; no legacy controls or heartbeat engine recreated |
| Runtime: audio/listening | Integrate current audio app, administrator-only; viewed-chat voice routing and autoplay control |
| Identity | Current single-file SOUL editor and global presence count |
| USER and identity history | No separate USER, versions or restore |
| Automation | Current task files/editor/scheduler; no old autonomy/rule engines |
| Memory | Recall toggle plus Songya settings link |
| Compaction | Pi defaults/native controls; no legacy compaction implementation |
| Tools | MCP management, per-user/context permissions, defaults and exposure; no intent guard |
| Sound library | Administrator-only link to current audio editor |
| Model templates and rendered preview | Omit both; no replacement request/context inspector |
| Raw | Administrator Advanced editor for current configuration |

## Configuration and applying changes

Use existing Clara and native Pi configuration sources. Global decisions must
actually apply globally: existing per-user values or resumed session state must
not override the shared model, timezone, automatic-recall switch, context policy or other
administrator-controlled settings. Personal thinking level, SOUL and image
character remain personal.

Use current SDK/package APIs and existing atomic file helpers. Preserve unrelated
configuration and document contents. Validate without loading a model, executing
task code or running a task. Any necessary one-time cleanup of superseded owned
configuration must not become permanent compatibility code or a migration test suite.

Apply changes through their existing reload behaviour. When a reload is required,
wait for accepted work to finish, then apply automatically. Preserve chats, task
state, paused state, pending messages and drafts; do not interrupt active work or
restart inference services merely to apply application preferences.

## Implementation sequence

1. Add shared/personal configuration handling and server-side administrator checks
   to the main app, using existing configuration sources.
2. Add the Settings navigation and approved sub-page forms; move the SOUL editor.
3. Add native task-source editing with header form controls and existing parsing.
4. Update queued-message controls and compact thinking/tool presentation in the
   bundled chat UI, using native Pi queueing and steering.
5. Finish the needed audio integration against the current standalone app.
6. Verify the affected current behaviour locally once; commit, push and deploy
   only when implementation is authorized.

Keep changes inside the main app and maintained packages that actually need them.
Keep maintained repositories deployed as Git checkouts/submodules and update
parent pins for any changed sub-repository. Do not touch unrelated edits, move
deployment folders, create deployment backups or update dependencies gratuitously.

## Verification

Use focused local checks for role enforcement, shared settings across profiles,
single-model behaviour on resume, SOUL round trips, task-header editing, queued
message edits/steering and idle reloads. Browser checks should cover the approved
controls and compact mobile layout. Use controlled providers and temporary data.

No live inference, migration/deprecation tests, redundant coverage tests or remote
test suites. Re-run only checks affected by a correction. Deployment checks are
limited to revision, health, served assets and brief affected-capability checks;
do not operate real microphones/speakers or generate media for verification.
