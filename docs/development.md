# Development and verification

Run root npm commands from the Clara checkout. The project uses npm workspaces:
`apps/clara-ui`. Android and
Rust have their own build systems.

## Requirements

Use Node.js 24 LTS with npm for browser asset builds and development/test tooling. Install locked dependencies with `npm ci`.

Native builds use `bash scripts/build.sh native` directly, without Node or npm.
The build entry needs Bash, Go, `flock` and GNU coreutils supporting
`mv --exchange --no-copy`. The complete build (`bash scripts/build.sh all`) also
builds browser assets. Its npm aliases delegate to the same entry.
Install build/test dependencies with `npm ci --include=dev` when the environment
would otherwise omit development dependencies. Root `jsdom`, `playwright-core`
and `ws` are test tooling; the UI workspace retains its bundled browser libraries.

No Node engine pin is currently declared in `package.json`.

Go 1.27+ builds Songya from the revision pinned in [tools/go.mod](../tools/go.mod).
`bash scripts/build.sh songya` produces `.bin/songya-mcp`, `.bin/songya-query`
and `.bin/songya-web` with CGO
disabled. Development, production builds and npm unit/coverage tests build these
tools first. The deployed runtime needs the binaries alongside the Clara checkout,
not a Go installation. See [memory integration](markdown-memory-engine.md).

Replacing Songya executables does not update existing MCP connections. In
production, those connections belong to `clara-execution.service`, which survives
restarts of `clara.service`. To load a new Songya binary, use the
[coordinated full release](operations.md#build-and-activate-an-authorized-release):
drain accepted work and hand over original observations/results before replacing
retained execution and starting Core. Verify `memory_maintenance` with
`action=status` through Clara's retained connection: its `runtime` reports the
running Songya version and attachment capabilities. Restarting only the public
service or testing a fresh standalone MCP process does not verify that connection.
Other stdio clients, including Codex, must reconnect their own Songya session.

The host running Go Core and native fixtures, and the retained execution toolbox,
need the ICU 78 runtime libraries
(`libicui18n.so.78`, `libicuuc.so.78` and `libicudata.so.78`; Fedora's `libicu`). Filename ordering and
context word boundaries preserve the established Node 24 ICU/en-US behavior. The build does not require
ICU headers or CGO. Their system ICU versions may differ, but both execution
environments must provide ICU 78.

The browser asset build does not install inference models or provision services.
Host audio additionally needs PulseAudio-compatible `pactl`/`parec`/`paplay`;
recorded-media conversion needs `ffmpeg`/`ffprobe`. Read the relevant feature guide
before running a provisioner.

Shell commands and interactive terminals use the [native process runtime](../packages/process-runtime/README.md).
Core embeds command execution and its terminal/admission/cleanup process roles;
the deployed application needs no separate process-runtime command host.

## Development loop

```sh
npm ci
npm run dev
```

The [native launcher](../packages/core/launcher.go) starts `.bin/core --run --dev`.
Go supervises the public application, retained executor and the existing Node/Vite
browser asset watcher. Rebuilding `.bin/core` replaces only Core; the executor
and asset watcher remain alive. An asset-watcher exit drains the application and
returns its failure status. Ctrl-C/SIGTERM stops the watcher and drains accepted
application work before stopping Core, then its executor.

`.bin/core --run --watch` watches only the Go binary and needs no Node runtime.
`--dev` adds browser build tooling; it introduces no Node application host.

Use a disposable home/configuration and controlled providers when development
must not use installed state. Native fixtures compose the real Go application
with disposable configuration and controlled providers. Node tooling does not host
application APIs, callbacks or supervisors.

`bash scripts/build.sh core` builds the Go application, `.bin/clara-configure`
and `.bin/clara-soul` operator
command. Settings, identity, instructions, workspace files, agenda and cooking
are linked into Core; their package check commands run native race tests and vet.

`bash scripts/build.sh all` builds native packages, Go application binaries and
browser assets. `npm run build` delegates to it. Run `.bin/core --run` directly;
`npm start` and `npm run server:start` are convenience aliases without
watchers. The public address remains in `server.hostname`/`port`; private owner
clients use `~/.clara/core.sock` and `~/.clara/execution.sock`.
Go serves native pages and assets directly; there is no backend Node bundle.

Builds finish selected binaries and browser assets in disposable output before
publication. Failed compilation/bundling preserves the published installation.
The builder serializes publication and exchanges complete browser directories;
binary files are individually renamed so a surviving executor retains its
original executable path. `bash scripts/build.sh install /completed/checkout`
installs the nine native binaries and complete browser assets without invoking
build tools. It is used by the boot updater after its committed build succeeds.

## Verification commands

Run development checks and tests on the workstation in `/home/aristath/clara`. `clara.local` is the deployment target; do not run test suites or test-only builds there.

- `npm run docs:check`: local links/anchors, fences, navigation, generated API/tool inventories.
- `npm run check` / `check:strict`: current TypeScript test/operator tooling and browser API declarations; strict also rejects unused locals/parameters.
- `npm run lint`: ESLint. `npm run format:check`: repository Prettier check.
- `npm test`: TypeScript/web/workspace Vitest unit tests.
- `npm run verify`: run the current behavioral suites once, without live inference.
- Commits format, lint, type-check, check documentation and build; they do not repeat the behavioral suites.
- `npm run build`: native production binaries and browser assets.
- `npm run test:e2e`: disposable native fixture/asset builds followed by real-browser tests using
  [vitest.e2e.config.ts](../vitest.e2e.config.ts).
- `npm run core:check`: Go host race tests and vet, including provenance, lost replies, streams and upgrade shutdown. Core bounds parallel test fixtures to four because each may launch nested native processes; application concurrency assertions and deadlines are unchanged.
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

Ordinary API/browser integration uses the production Go executor and an isolated
home/program path without Node/npm. The test driver retains its browser/provider
tooling separately. Only explicit publication-fault cases use the finite native
observation relay. Clock/socket control is test-host wiring, not a production
application option. See [native coverage](go-native-coverage-handoff.md).

Memory integration tests use a real `songya-web` process against a disposable
store and a controlled embedding provider. `songya:build` builds the MCP, query
CLI and HTTP executable from the same pinned revision. Recall policy belongs to
Songya; tests must not recreate per-role threshold or count settings in Clara.
