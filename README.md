# Clara

A local-first SvelteKit runtime for Clara: chat, tool use, scheduled tasks, and profile-local memory. It is designed for a single device running a shared local LLM/GPU runtime, with per-user chat data and device-wide scheduling state.

Clara also owns local microservices under `apps/`, such as the avatar kiosk and e-paper adapters. They remain separate runtime services and display peripherals, but are versioned, validated, and deployed from this repo.

## Development

```sh
npm install
npm run dev
```

Open the dev server printed by Vite, usually `http://localhost:5173`.

## Validation

```sh
npm run check
npm run avatar:check
npm run check:strict
npm test
npm run build
npm run epaper:renderer:check
python3 apps/unicorn-status/server_test.py
python3 apps/epaper-framebuffer/server_test.py
```

`check:strict` runs TypeScript with unused local and unused parameter checks before `svelte-check`.

## Runtime Shape

- Chat runs through `src/routes/api/chat/+server.ts`, with execution state in `src/lib/server/chat-runner.ts`.
- Scheduled automation is stored as self-contained task Markdown in `data/tasks`; user-defined tasks live in `~/.clara/tasks`.

- Scheduler state and queued task work live in `~/.clara/app.sqlite`, because the device has one shared LLM/GPU execution budget.

- User-private chat history, assets, identity, scratchpad files, and settings live under `~/.clara/users/<user-id>/`.
- The avatar kiosk service lives in `apps/avatar-kiosk` and listens on `127.0.0.1:2747` by default.

Start with [docs/README.md](docs/README.md) for the full map.
