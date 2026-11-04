# Development and verification

Run root npm commands from the Clara checkout. The project uses npm workspaces:
`apps/clara-web`, `packages/clara-shared`. Android and
Rust have their own build systems.

## Requirements

Use Node.js 24 LTS with npm. Install locked dependencies with `npm ci`.

No Node engine pin is currently declared in `package.json`.

Go 1.27+ builds the independently versioned Markdown memory engine pinned in
[tools/go.mod](../tools/go.mod). `npm run memory:build` produces `.bin/memory`
with CGO disabled. Development, production builds, and npm unit/coverage test
commands build this tool first. The deployed runtime needs the binary alongside
the Clara checkout, not a Go installation. This build step does not activate the
new backend or migrate records; see [memory engine integration](markdown-memory-engine.md).

The TypeScript build does not install inference models or provision services.
Host audio additionally needs PulseAudio-compatible `pactl`/`parec`/`paplay`;
recorded-media conversion needs `ffmpeg`/`ffprobe`. Read the relevant feature guide
before running a provisioner.

Shell commands and interactive terminals use the [native process runtime](../packages/process-runtime/README.md).
`npm run tools:build` includes its binary; the deployed runtime needs `.bin/process-runtime`
alongside the checkout.

## Development loop

```sh
npm ci
npm run dev
```

[scripts/dev.mjs](../scripts/dev.mjs) watches Vite server builds, restarts
`build/index.js`, and starts the web dev server on port 5174. Web `/api` traffic
proxies to port 3000. This is an HTTP development process.
Background work starts with HTTP, so use development-specific home/config/model
services when you do not intend to use production state.

`npm run build` type-checks/builds React, bundles `build/index.js`,
then copies React assets into the build. `npm start` and `npm run server:start`
start the standalone backend. `npm run web:preview` serves a
web preview on port 4174 and still needs the backend on 3000.

## Verification commands

- `npm run docs:check`: local links/anchors, fences, navigation, generated API/tool inventories.
- `npm run check` / `check:strict`: Core TypeScript; strict also rejects unused locals/parameters.
- `npm run shared:check`, `web:check`: workspace type checks.
- `npm run lint`: ESLint. `npm run format:check`: repository Prettier check.
- `npm test`: TypeScript/web/workspace Vitest unit tests.
- `npm run test:coverage`: V8 coverage. `test:changed-coverage` also checks changed executable TS lines.
- `npm run build`: production build and web type check.
- `npm run test:e2e`: web build followed by real-browser tests using
  [vitest.e2e.config.ts](../vitest.e2e.config.ts).
- `npm run url-summarizer:check`: Rust tests for the summarizer.
- `python3 -m unittest discover -s scripts/tests`: Python adapter tests.

Browser tests need Playwright's Chromium. Use `npx playwright install chromium`
when it is absent. The E2E setup and service stubs are in the configuration and
individual fixtures; unit/E2E tests are not proof of a live production model or phone.

[lefthook.yml](../lefthook.yml) runs formatters, documentation checks, lint,
type checks, build, unit tests, and browser E2E serially when the staged file globs
apply. Rust/Python have their own checks. `npm ci` installs hooks through `prepare`.
For Markdown-only changes, run documentation/format checks; runtime changes need
the applicable full gate. Do not run repository-wide fixing formatters merely to
format one document, because they also modify other languages and files.

## Android wrapper

See [the Android README](../apps/clara-app/README.md) for JDK 21, SDK/API 36,
the single app module, signing, packaging, and disposable-emulator acceptance.
Pairing and tunnel forwarding are owned by [mobile access](../src/lib/server/mobile). No native synchronization protocol remains.

## Maintenance helpers

Chat recall searches Markdown directly; there is no chat embedding indexer.
Soul/reaction and memory-review scripts operate on real stored user data. Their existence is not a reason to run
them during an ordinary code check.

`npm run eval:playbook -- <id>` calls the authenticated playbook validation route.
It validates the definition without running its steps or model calls. It needs a
running Core and the owner's service credential. Executing a playbook through its
run tool/API is separate and performs real actions; use isolated development
fixtures when those actions should not affect production.

## Keeping docs current

Follow [documentation maintenance](documentation.md). API handlers and tool
schemas generate complete inventories, while behavior, storage ownership, and
operations require source review. Keep acceptance snapshots dated and tied to
SHAs; a historical passing suite is not a current release check.

## Local qualification settings

Optional live-model checks read the ignored `.test-config.json` in the checkout.
Ordinary tests skip these checks unless the corresponding setting is supplied.
For example:

```json
{
  "innerLiveUrl": "http://127.0.0.1:8080/v1",
  "compactionLive": "1"
}
```

Application settings remain in `~/.clara/shared/settings.json` and
[operational settings](../data/runtime.json). Tests do not use environment overrides.
