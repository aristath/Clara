# Terminal, web, and shared clients

Clara's clients expose one Core runtime with different interaction paths.
See [architecture](architecture.md), [API](api.md), and the
[Android companion guide](../apps/clara-app/README.md) for boundaries.

## Foreground terminal

`npm run build && npm start` opens the Ink TUI and starts the API. The
[terminal entry](../src/tui/index.tsx) requires both stdin and stdout to be TTYs;
use `npm run server:start` for a noninteractive HTTP process. The production
user service launches it in Ptyxis inside Toolbox.

The kiosk displays time, weather, system metrics, status, calendar, and todos.
Typing/submitting a message enters chat using a durable terminal conversation.
The terminal appends the user's message and starts direct persistent chat; it
does not use the web composer queue. While a terminal reply is active, a new
text submission is blocked.

- Enter sends; Escape cancels an active response or clears idle input.
- Arrow up/down and Page Up/Down scroll chat; left/right and Home/End edit input.
- Ctrl+C shuts down the runtime; Ctrl+O opens terminal image attachments.
- `/image [N]` opens a displayed image; `/audio [N]` plays a displayed audio
  asset on Clara's selected host output.

The web slash-command catalog is not the terminal's command catalog. Terminal
asset viewing and host playback differ from playing audio in a browser/phone.
See [images](images.md) and [voice](voice.md).

## React web interface

The production web interface is mounted at `/app/`. Development port 5174 proxies
API traffic to 3000; preview uses 4174. The
[application routes](../apps/clara-web/src/App.tsx) cover chat, overview, files,
artifacts, profile, settings, memory, calendar, todos, skills, connect, and diagnostics.
There is no current Markdown task editor.

Chat uses the [durable queue](chat-queue.md), indexed stream replay, raw transcript
history, skill/agent selection, owned attachments, and explicit privacy unlock.
[Shared slash commands](../packages/clara-shared/src/slash-commands.ts) are
`/new`, `/sessions`, `/model [model-id]`, `/clear`, `/compact`, and `/help`.
Clear removes user content; compact only changes active context snapshots.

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
chat, queued web chat, phone Pipe, and terminal behavior. Tests are in the
[development guide](development.md); a passing build alone does not prove an
Android install or current deployed frontend bundle.
