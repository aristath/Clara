# Clara

Clara is a self-hosted personal assistant with streaming chat, tools, semantic memory,
calendar events, todos, governed automations, voice, images, email, and a native Android companion.
One TypeScript runtime serves the Hono API and background services. A React web
interface provides chat and administration; the Kotlin/Compose Android app connects through Clara Pipe.

## Start locally

Use Node.js 24 LTS and npm, with a C++ toolchain for `better-sqlite3` if its
prebuilt binary is unavailable. Builds and development also require Go 1.27+ for
the pinned standalone memory engine. Run commands from the repository root.

```sh
npm ci
npm run dev
```

Development runs Hono on port 3000 and the web UI at
<http://localhost:5174/app/overview>. To build and start the standalone backend:

```sh
npm run build
npm start
```

The backend starts the API and serves the built web app at
<http://localhost:3000/app/overview>. `npm run server:start` is an alias for the
same entry point. No terminal session or graphical desktop is required.

In Settings, configure an OpenAI-compatible LLM endpoint and select a model.
Clara defaults to `http://localhost:8080/v1` but does not download or launch a chat
model itself. Provider context metadata or the user preference `contextSize`
sets the planning window; without either, Core uses a conservative 16384-token
planning budget. New profiles initially accept PIN `0000`; set the
profile PIN before exposing the web interface.

## Documentation

Start with the [documentation index](docs/README.md).

- [Development](docs/development.md): commands, test gates, native dependencies, Android builds.
- [Architecture](docs/architecture.md) and [storage](docs/storage.md): modules and durable state.
- [Configuration](docs/configuration.md) and [operations](docs/operations.md): settings, services, backup, recovery.
- [Chat](docs/chat.md), [tools](docs/tools.md), and [API](docs/api.md): execution and client contracts.
- [Media library](docs/media-library.md): generated files, previews, rename, and deletion.
- [Vocal sound library](docs/sound-library.md): label recordings, preview presets, and perform inline sound sequences.
- [Android](apps/clara-app/README.md): native companion setup and capability guides.

Installations still converting SQLite job storage must follow the
[tool-job cutover guide](docs/tool-job-storage.md) before starting file-backed runtime code.
Already converted installations do not repeat migration on normal releases.

## Sound credits

The vocal recordings in [`data/female-sounds`](data/female-sounds) come from
**Voices – Essentials** by NOX SOUND, part of the
[Essentials Series](https://nox-sound-design.itch.io/essentials-series-sfx-nox-sound).
The recordings are released under CC0. Clara's copies have been converted to
Ogg Opus and their filenames simplified; the recorded performances are intact.

## Check changes

```sh
npm run docs:check
npm run check
npm run shared:check
npm run pipe:check
npm run web:check
npm run lint
npm test
npm run build
npm run test:e2e
```

See [development](docs/development.md) for change-specific checks and
[documentation maintenance](docs/documentation.md) for keeping these guides current.
