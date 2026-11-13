# Native production build and startup

M7.4 is in progress.
Implementation baseline: `0fd65b860ecf373a579f7f34fd2ba793ace7799a`.
TS/Node predecessor source: pre-native lifecycle `e923c7d4e^` and the development
wrapper removed in `e2f49f23d`. These are source-review references only.

## Build and execution ownership

| Entry                                                           | Current responsibility                                                                                        |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `bash scripts/build.sh native`                                  | Nine native production executables using Go; no Node/npm invocation                                           |
| `core`, `songya`, `audio`, `calendar`, `playbooks` build groups | Existing documented native utility/application rebuilds                                                       |
| `bash scripts/build.sh all`                                     | Complete native and browser build, with output staged before publication                                      |
| `bash scripts/build.sh assets`                                  | Browser asset build; `--watch` delegates to the existing watcher                                              |
| `bash scripts/build.sh install /completed/checkout`             | Install completed binaries/assets without invoking build tools                                                |
| `.bin/core --run`                                               | Existing native supervisor; no dependency installation or compilation at startup                              |
| `clara.service` / `clara-execution.service`                     | Existing Go application and retained execution owners                                                         |
| `self-update.service` / installed updater                       | Boot-only committed build, then fast-forward and installation; independent component policies remain separate |

The npm commands delegate to the same build entry. Root `jsdom`, `ws` and
`playwright-core` retain their actual development/test roles; required UI
libraries remain bundled into browser assets. There is no application TS entry
or backend Node bundle to rebuild. Node is required for browser/tooling builds,
not for application startup, native builds or installing completed artifacts.

The existing toolbox remains necessary for physical execution, media/audio
utilities and native runtime libraries. Core and retained execution require ICU
78 in their respective environments. Independent MCP/model/search/media services
retain their own runtimes. The separately installed `clara-chat.service` is an
independent Pi terminal interface outside this repository and is preserved.

## Build failure and recovery

Compilation/bundling finishes in disposable output before replacing published
artifacts. A failed build leaves existing binaries and browser assets available.
Publication is serialized. Browser directories are exchanged atomically on the
same filesystem using GNU coreutils. Binary files are individually renamed;
replacing their containing directory would break a surviving executor's native
helper executable path. Existing test/operator utilities are preserved.

The boot updater builds committed remote main in a detached checkout before
advancing live source. It rejects local tracked edits or another branch rather
than resetting them. Clara's build/install is retried on every boot, including
when the source revision has not changed after a failed/interrupted attempt.
The same installer publishes the completed artifacts. The independent URL
summarizer still builds and installs through its existing toolchain.

Do not run the updater as a diagnostic or invoke its container/package upgrade
path during deployment. Normal releases use the coordinated native drain and
original observation handoff documented in operations. No new application
store, policy owner, supervisor, recovery ledger or deployment backup is added.

## Coordination and remaining proof

This milestone changes build/dependency/startup/updater wiring and its
documentation; it does not alter image/media APIs or domain execution.

Controlled local tests exercise interrupted scratch recovery, serialized
publication, current build/install failure behavior and real
disposable Git update/retry/edit preservation. They use inert build/container
tools and do not run inference, notifications, devices or production tests.
All eight focused build/update checks pass, as do the actual native/browser
build, shell syntax, Ruff, lint, types and documentation checks. The normal
workstation gate passes all native race/vet/filesystem checks, 313 unit tests
and 84 browser tests; its existing optional Android case remains inactive.
Native coverage includes startup, development watching, retained-executor drain
and actual Core process-loss recovery with Node unavailable.

Locked package versions, sources and integrity values are unchanged.

Final integration, exact release verification and task cleanup remain pending.
Mark M7.4 complete only after those are proved.
