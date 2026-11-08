# JavaScript playbook execution

M4.2 is in progress, from committed predecessor `0f30d6c1`. This document does not claim an application cutover or release.
M4.1 owns execution callbacks and their durable results; M4.2 owns JavaScript
evaluation. M4.3 owns bundled helper rewrites, M4.4 provider orchestration and
M4.5 the final queue-supervisor handoff.

## Actual script inventory

The scripts use CommonJS and ES modules, sibling `import.meta.url` paths,
async functions/promises, mutable script inputs, structured console output,
filesystem reads/writes/directories/removal, SHA-256, random integers, and child
processes. Image preparation recursively runs JavaScript via `process.execPath`;
Python and shell pipeline scripts also remain supported.

The exposed application helpers are `prompt`, `run`, `tool`, `magi`,
`runPlaybook`, `toolResult`, `finish`, `imageSource`, `renderImage`, `videoSource`
and `renderVideo`, plus the `playbook` value. Existing predecessor tests also
require timers, Buffer, URL and fetch.
The top body's `__dirname` remains the definition root, while ordinary relative
filesystem paths use the application working directory. Child scripts use their
prepared working directory and their own module location.

## Native boundary

`packages/playbook-runtime/javascript` evaluates scripts with
[Goja](https://github.com/dop251/goja). It reuses
[goja_nodejs](https://github.com/dop251/goja_nodejs) for module resolution,
timers, buffers, URLs and standalone-helper console formatting.
[esbuild's Go transform API](https://esbuild.github.io/api/#transform) handles
the actual `.mjs` imports and per-file `import.meta.url`; it does not invoke Node.

Focused probes exposed relative-URL resolution and lone-surrogate JSON gaps.
Relative references are resolved before constructing URL objects. JSON parsing
and boundary values reuse storage's ordered UTF-16-preserving `jsonvalue` code.

Every runtime belongs to one invocation. JavaScript accesses stay on its event
loop. Helper IDs are allocated synchronously in invocation order. The native
execution owner performs checkpoint preflight before calling lazy `Prepare`, so
cached results do not evaluate context getters or `toJSON` again. Prompt context
retains ordered entries and per-value serialization; undefined remains distinct
from null. Script return values do not replace helper outputs.
Captured helper environments retain strings and explicit variable deletions.
Assigning JavaScript `undefined` removes the child variable; `null` remains the
literal string `"null"`, matching the existing process boundary.

Cancellation interrupts busy JavaScript and drains admitted native callbacks.
Filesystem operations use shared storage. Physical children require the caller's
registered process capability. Recursive JavaScript children reuse the engine
with ordinary helper-script globals; they do not receive playbook capabilities.
No JavaScript heap or additional durable journal is serialized.

Callback failures preserve filesystem `code`, negative `errno`, `syscall` and
`path` from standard Go error causes. A wrapped native error reporting
`OutcomeUnknown() bool` retains `outcomeUnknown: true` in JavaScript so a script
can inspect an uncertain action instead of treating it as an ordinary failure.
If that failure escapes the script, `ScriptError.OutcomeUnknown()` retains its
classification for the native callback owner.
Already-cancelled invocations stop before reading or executing their source.

## Qualification so far

`javascript/testdata/orchestrator-node.json` captures 20 cases through the actual
pinned TS `runOrchestrator`, using disposable data and Node 24.22.2.
`javascript/testdata/helpers-node.json` captures 15 actual bundled/customized
helper operations, including exact stdout and every written-file hash.
The deployed LEDs script is included with controlled lighting replies; no
physical lighting call is dispatched by its predecessor capture or native check.
`javascript/testdata/environment-node.json` separately captures mutable environment
values through the same TS runner and a real native shell child, including
deletion, null, numeric and boolean values.

Those comparisons and focused native race tests passed before application
integration. They cover recursive image preparation, identity selection,
reference composition, video preparation, module caching, UTF-16, async behavior,
cached-helper replay, cancellation and admitted-callback settlement.

The standalone engine dependency passed the normal commit gate: 3,621 unit and
164 browser tests, native race/vet/filesystem, types, documentation and build.
All 116 tests in the image workflow, video render, generation references and
identity selection families passed through a test-only native executable,
preserving their existing assertions. It is not an application execution path.

The shared process request also accepts an exact argument vector, replacement
environment, capture size and binary result. Binary results retain raw bytes as
base64 through the existing transport, including the overflow fact needed for
`spawnSync` errors. Ordinary shell results keep their existing wire shape. The
registered execution owner still admits, cancels and retains each process.

Focused removal regressions confirm that shared storage retains the actual
symlink-parent target and trailing-directory meaning. Empty paths do not select
the working directory, and native final-dot guards remain intact. Storage and
JavaScript race checks and all 116 helper workflow tests passed with this repair;
its final integrated qualification is still pending.

The separate image-provider orchestration in `integrations/imagegen.ts` still
selects Node for custom JavaScript render scripts; the deployed image renderer is
Python. That physical executor belongs to M4.4. Helper preparation and recursive
JavaScript execution belong to M4.2; this does not claim a Node-free application.

Remaining work includes native application integration with qualified M4.1,
complete source-review rounds, normal repository gates, removal of the replaced
Node evaluator, coordinated deployment and one brief production verification.
