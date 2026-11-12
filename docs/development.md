# Development and verification

Run root npm commands from the Clara checkout. The project uses npm workspaces:
`apps/clara-ui`, `packages/clara-shared`. Android and
Rust have their own build systems.

## Requirements

Use Node.js 24 LTS with npm. Install locked dependencies with `npm ci`.

No Node engine pin is currently declared in `package.json`.

Go 1.27+ builds Songya from the revision pinned in [tools/go.mod](../tools/go.mod).
`npm run songya:build` produces `.bin/songya-mcp` and `.bin/songya-query` with CGO
disabled. Development, production builds and npm unit/coverage tests build these
tools first. The deployed runtime needs the binaries alongside the Clara checkout,
not a Go installation. See [memory integration](markdown-memory-engine.md).

Replacing Songya executables does not update existing MCP connections. In
production, those connections belong to `clara-execution.service`, which survives
restarts of `clara.service`. After deploying a new Songya binary, drain application
work, stop `clara.service`, restart `clara-execution.service`, and start
`clara.service` again. Verify `memory_maintenance` with
`action=status` through Clara's retained connection: its `runtime` reports the
running Songya version and attachment capabilities. Restarting only the public
service or testing a fresh standalone MCP process does not verify that connection.
Other stdio clients, including Codex, must reconnect their own Songya session.

The host running Go Core and native fixtures, and the retained execution toolbox,
need the ICU 78 runtime libraries
(`libicui18n.so.78`, `libicuuc.so.78` and `libicudata.so.78`; Fedora's `libicu`). Filename ordering and
context word boundaries use the same ICU/en-US behavior as the deployed Node 24
runtime. The build does not require
ICU headers or CGO. Their system ICU versions may differ, but both execution
environments must provide ICU 78.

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

[scripts/run.mjs](../scripts/run.mjs) starts the public Go host, one private Node
Core, the Vite server-build watcher and the web dev server on port 5174. Web
`/api` traffic still reaches port 3000. A rebuilt Go binary restarts only Go;
a rebuilt `build/index.js` replaces only the legacy child. Repeated build events
cannot launch two replacement execution owners. Unexpected child exits recover
that child independently; stopping the launcher drains legacy before stopping
Go so native stores remain available for settlement.

Background work remains in Node, so use disposable home/config/model services
when development should not use installed state. The `backgroundServices: false`
runtime option is for controlled fixtures and the native UI preview. The production private
entry keeps background services enabled after its owner handshake.

`npm run core:build` builds the Go application and `.bin/clara-configure` operator
command. Settings, identity, instructions, workspace files, agenda and cooking
are linked into Core; their package check commands run native race tests and vet.

`npm run build` builds the native packages and Go host, builds the native browser modules,
bundles the legacy Node entry and copies its assets. `npm start` and
`npm run server:start` launch the complete pair without watchers. The public
address stays in `server.hostname`/`port`; private Node uses
`~/.clara/legacy-core.sock` and owner clients use `~/.clara/core.sock`. The public Go application serves the native pages and assets directly.

## Verification commands

Run development checks and tests on the workstation in `/home/aristath/clara`. `clara.local` is the deployment target; do not run test suites or test-only builds there.

- `npm run docs:check`: local links/anchors, fences, navigation, generated API/tool inventories.
- `npm run check` / `check:strict`: Core TypeScript; strict also rejects unused locals/parameters.
- `npm run shared:check`: shared workspace types; `npm run check` includes native browser sources.
- `npm run lint`: ESLint. `npm run format:check`: repository Prettier check.
- `npm test`: TypeScript/web/workspace Vitest unit tests.
- `npm run verify`: run the current behavioral suites once, without live inference.
- Commits format, lint, type-check, check documentation and build; they do not repeat the behavioral suites.
- `npm run build`: production build and web type check.
- `npm run test:e2e`: disposable native fixture/asset builds followed by real-browser tests using
  [vitest.e2e.config.ts](../vitest.e2e.config.ts).
- `npm run core:check`: Go host race tests and vet, including provenance, lost replies, streams and upgrade shutdown.
- `npm run url-summarizer:check`: Rust tests for the summarizer.
- `python3 -m unittest discover -s scripts/tests`: Python adapter tests.

Browser tests need Playwright's Chromium. Use `npx playwright install chromium`
when it is absent. The E2E setup and service stubs are in the configuration and
individual fixtures; unit/E2E tests are not proof of a live production model or phone.

[lefthook.yml](../lefthook.yml) runs formatters, documentation checks, lint,
and type/build checks serially when the staged file globs apply. Behavioral
suites run explicitly through `npm run verify`, once per completed change. Rust/Python have their own checks. `npm ci` installs hooks through `prepare`.
For Markdown-only changes, run documentation/format checks; runtime changes need
the applicable full gate. Do not run repository-wide fixing formatters merely to
format one document, because they also modify other languages and files.

## Android wrapper

See [the Android README](../apps/clara-app/README.md) for JDK 21, SDK/API 36,
the single app module, signing, packaging, and disposable-emulator acceptance.
Pairing uses [Core auth](../packages/core/auth_routes.go); tunnel forwarding and active-stream revocation belong to [native mobile access](../packages/core/mobile.go). No native synchronization protocol remains.

## Maintenance helpers

Chat recall searches Markdown directly; there is no chat embedding indexer.
`.bin/clara-soul update|mark --user <id>` changes real stored identity/reaction
data through the running Go owner. Do not run these commands during an ordinary
code check. `count`, `list` and `inspect` are read-only; see [identity](identity.md#daily-reaction-driven-update).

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

## Test isolation

Tests use disposable data and controlled model/provider doubles. They never run live inference. Test cases must protect current behavior: meaningful results, permissions, data integrity, cancellation, recovery and user interactions. Historical implementation parity, migration replay, frozen old-source hashes and coverage-percentage gates are not release requirements.

Memory integration tests use a real `songya-web` process against a disposable
store and a controlled embedding provider. `songya:build` builds the MCP, query
CLI and HTTP executable from the same pinned revision. Recall policy belongs to
Songya; tests must not recreate per-role threshold or count settings in Clara.
