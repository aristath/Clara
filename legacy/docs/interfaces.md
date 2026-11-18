# Web, Android, and shared clients

Clara's clients expose one Core runtime with different interaction paths.
See [architecture](architecture.md), [API](api.md), and the
[Android wrapper guide](../apps/clara-app/README.md) for boundaries.

## Standalone backend

`bash scripts/build.sh all && .bin/core --run` builds and starts the API, background services, and web
assets without a graphical session or interactive stdin. `npm run server:start`
uses the same entry point. The [Core service](../systemd/clara.service) runs on the host; the retained native
executor runs in the `clara` toolbox independently of either client. See [operations](operations.md).

## Native web interface

The production interface is served by the Go application, with Chat at `/chat`
and the remaining destinations under the vertical More menu. Existing `/app/*`
links redirect to their native destinations. The [native router](../apps/clara-ui/handler.go)
covers chat, overview, files, media, profile, settings, calendar, todos, skills,
connect, desktop and diagnostics. Memories opens Songya on the browser hostname,
port 8664, in a separate tab.
[Desktop access](desktop.md) opens the existing GNOME desktop through an authenticated
Guacamole browser connection, reached under More.
The [media library](media-library.md) manages saved images, audio, video, breathing
presets, and other published files; the old artifacts route redirects there.
The [Playbooks interface](playbooks.md) edits folder definitions and their Markdown prompts;
Runs combines durable chat and playbook history, supports cancellation, and
offers retry for playbook runs.

Chat uses the [durable queue](chat-queue.md), a [shared live connection](web-live-updates.md),
indexed stream replay, stored conversation
history, skill/agent selection, owned attachments, and explicit privacy unlock.
The web renders Markdown headings, lists, emphasis, links, and code, with
collapsible reasoning and canonical tool disclosures. Streaming accumulates ordered
content parts directly. Persisted messages are not rewritten.
The web transcript initially renders ten visible messages, with **Load more**
revealing earlier groups of ten while preserving the reading position. This
changes web rendering only, not model context or stored/other-client history.
Complete historical traces only reuse canonical parts with equivalent payloads;
distinct results remain visible. Tool markers inside reasoning stay in the complete
or unfinished reasoning block rather than splitting it into public prose.

[Shared slash commands](../apps/clara-ui/src/browser/slash-commands.js) are
`/new`, `/sessions`, `/model [model-id]`, `/clear`, and `/help`.
Clear removes user content. Context rollover changes only the model request;
the saved conversation remains intact.

The [native shell](../apps/clara-ui/shell.js) owns document navigation, theme,
account transitions and the terminal. Locally built browser modules reuse
framework-independent client and formatting helpers. Core owns authentication
and domain API admission. Host microphone listening uses an authenticated
foreground lease; browser/Android audio playback is independent of host output.

## Shared packages

[Browser helpers](../apps/clara-ui/src/browser/README.md) provide JavaScript transport,
content presentation, NDJSON parsing, formatting and editable browser state. Go
owns persisted contracts, settings normalization, permissions and model policy.
The Android shell loads the same web build at runtime and keeps only pairing, authentication, lifecycle and file handoffs natively.

Updating a shared contract requires checking all consumers, including direct
chat, queued web chat, and the paired WebView. Tests are in the
[development guide](development.md); a passing build alone does not prove an
Android install or current deployed frontend bundle.
