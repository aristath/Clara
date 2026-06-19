# Clara

A local-first terminal runtime for Clara: chat, tool use, scheduled tasks, calendar, todos, status, and profile-local memory. It is designed for a single device running a shared local LLM/GPU runtime, with per-user chat data and device-wide scheduling state.

The primary Clara surface is the TypeScript TUI. The Hono API and React web UI remain available as Clara's data/runtime layer and secondary admin surface.

## Development

```sh
npm install
npm run dev
npm run build
npm start
```

`npm start` opens Clara's terminal interface. The web surface is served by the same runtime at `http://localhost:3000`.

Core Clara is launched as a foreground terminal app. Auxiliary services may still run under systemd, but Clara itself is not installed as a background web service.

## Validation

```sh
npm run check
npm run check:strict
npm test
npm run build
```

`check:strict` runs TypeScript with unused local and unused parameter checks enabled.

## Runtime Shape

- Chat runs through `src/server/routes/api/chat/route.ts`, with execution state in `src/lib/server/chat/runner.ts`.
- Scheduled automation is stored as self-contained task Markdown in `data/tasks`; user-defined tasks live in `~/.clara/tasks`.

- Scheduler state and queued task work live in `~/.clara/app.sqlite`, because the device has one shared LLM/GPU execution budget.

- User-private chat history, assets, identity, scratchpad files, and settings live under `~/.clara/users/<user-id>/`.
- Clara's visible status is stored in `~/.clara/app.sqlite` and set through the `set_status` tool.

Start with [docs/README.md](docs/README.md) for the full map.
