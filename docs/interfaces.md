# Web, Android, and shared clients

Clara's clients expose one Core runtime with different interaction paths.
See [architecture](architecture.md), [API](api.md), and the
[Android companion guide](../apps/clara-app/README.md) for boundaries.

## Standalone backend

`npm run build && npm start` starts the API, background services, and built web
assets without a graphical session or interactive stdin. `npm run server:start`
uses the same entry point. The [Core service](../systemd/clara.service) runs it
inside the `clara` toolbox independently of either client. See [operations](operations.md).

## React web interface

The production web interface is mounted at `/app/`. Development port 5174 proxies
API traffic to 3000; preview uses 4174. The
[application routes](../apps/clara-web/src/App.tsx) cover chat, overview, files,
media library, profile, settings, memory, calendar, todos, skills, connect, desktop, and diagnostics.
[Desktop access](desktop.md) opens the existing GNOME desktop through an authenticated
Guacamole browser connection, reached under More.
The [media library](media-library.md) manages saved images, audio, video, breathing
presets, and other published files; the old artifacts route redirects there.
The [Playbooks interface](playbooks.md) edits Markdown and folder definitions;
Runs combines durable chat and playbook history, supports cancellation, and
offers retry for playbook runs.

Chat uses the [durable queue](chat-queue.md), a [shared live connection](web-live-updates.md),
indexed stream replay, stored conversation
history, skill/agent selection, owned attachments, and explicit privacy unlock.
The web renders Markdown headings, lists, emphasis, links, and code, with
collapsible reasoning and canonical tool disclosures. Streaming accumulates ordered
content parts directly. Historical inline tool traces pass through a read-only
[display adapter](../packages/clara-shared/src/display-content.ts); Android isolates
its corresponding cache adapter in
[DisplayContent.kt](../apps/clara-app/system/src/main/kotlin/clara/app/system/chat/DisplayContent.kt).
Persisted messages are not rewritten.
The web transcript initially renders ten visible messages, with **Load more**
revealing earlier groups of ten while preserving the reading position. This
changes web rendering only, not model context or stored/other-client history.
Complete historical traces only reuse canonical parts with equivalent payloads;
distinct results remain visible. Tool markers inside reasoning stay in the complete
or unfinished reasoning block rather than splitting it into public prose.

Clara's persisted presence appears in the app topbar. `set_status` and
`POST /api/status` publish `status.updated` activity after file publication;
the web restores the saved status and subscribes to live updates with reconnect replay.
Status is shared across users and stored in `shared/status.json`; see [status storage](status.md).
[Shared slash commands](../packages/clara-shared/src/slash-commands.ts) are
`/new`, `/sessions`, `/model [model-id]`, `/clear`, and `/help`.
Clear removes user content. Context rollover changes only the model request;
the saved conversation remains intact.

The [web entry](../apps/clara-web/src/main.tsx) owns authentication gating,
React Query, Mantine, and router configuration. Its runtime configuration
selects the API/router origin. Host microphone listening uses an authenticated
foreground lease; browser/Android audio playback is independent of host output.

## Shared packages

[@clara/shared](../packages/clara-shared/README.md) owns TypeScript transport/client,
content parts, NDJSON parsing, formatting, settings, and tool permission contracts.
[@clara/pipe](../packages/clara-pipe/README.md) owns CLP1 framing, canonical JSON,
changelog/sync client, and test vectors. Android implements the same wire contract
in Kotlin, rather than executing these TypeScript packages.

Updating a shared contract requires checking all consumers, including direct
chat, queued web chat, and phone Pipe. Tests are in the
[development guide](development.md); a passing build alone does not prove an
Android install or current deployed frontend bundle.
