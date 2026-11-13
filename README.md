# Clara

Clara is a self-hosted personal assistant with streaming chat, tools, semantic memory,
calendar events, todos, governed automations, voice, images, email, and a thin Android web wrapper.
The Go application serves the native HTML/Alpine UI and owns public APIs,
application policy and background services. A retained Go executor owns physical
processes and accepted results across application restarts. The web
interface provides chat and administration; the Kotlin Android shell displays the same server-hosted UI through the existing tunnel.

## Start locally

Builds need Go 1.27+, Bash, GNU coreutils with `mv --exchange --no-copy`, and
`flock`. Node.js 24 LTS and npm build browser assets and run development/test
tooling. The running application needs its built binaries and assets, not Node,
npm, node_modules or a Go installation. See [native dependencies](docs/development.md#requirements).
Run commands from the repository root.

```sh
npm ci
npm run dev
```

Development runs the Go application at its configured address, normally
<http://localhost:3000/app/overview>, with the browser asset watcher.
To build and start the application:

```sh
bash scripts/build.sh all
.bin/core --run
```

The backend starts the API and serves the built web app at
<http://localhost:3000/app/overview>. `npm run server:start` is an alias for the
same native entry point; `npm run build` is a convenience alias for the complete
build above. No terminal session or graphical desktop is required.

For native-only rebuilds, use `bash scripts/build.sh native` (or `core`, `songya`,
`audio`, `calendar`, `playbooks`). These commands need no Node/npm installation.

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
- [Android](apps/clara-app/README.md): QR-paired wrapper build and setup.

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
npm run lint
npm test
npm run build
npm run test:e2e
```

See [development](docs/development.md) for change-specific checks and
[documentation maintenance](docs/documentation.md) for keeping these guides current.
