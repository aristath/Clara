# Assistant

A local-first SvelteKit assistant for chat, tool use, scheduled pipelines, and profile-local memory. It is designed for a single device running a shared local LLM/GPU runtime, with per-user chat data and device-wide scheduling state.

## Development

```sh
npm install
npm run dev
```

Open the dev server printed by Vite, usually `http://localhost:5173`.

## Validation

```sh
npm run check
npm run check:strict
npm test
npm run build
python3 -m unittest hardware/unicorn_status_daemon_test.py
```

`check:strict` runs TypeScript with unused local and unused parameter checks before `svelte-check`.

## Runtime Shape

- Chat runs through `src/routes/api/chat/+server.ts`, with execution state in `src/lib/server/chat-runner.ts`.
- Reusable tasks are stored as core Markdown in `data/tasks`; user-defined tasks live in `~/.assistant/tasks`.
- Chained pipelines are stored as core JSON in `data/pipelines`; user-defined pipelines live in `~/.assistant/pipelines`.
- Scheduler state and queued pipeline work live in `~/.assistant/app.sqlite`, because the device has one shared LLM/GPU execution budget.
- User-private chat history, assets, identity, scratchpad files, and settings live under `~/.assistant/users/<user-id>/`.

Start with [docs/README.md](docs/README.md) for the full map.
