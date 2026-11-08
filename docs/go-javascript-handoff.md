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

`javascript/testdata/orchestrator-node.json` captures 21 cases through the actual
pinned TS `runOrchestrator`, using disposable data and Node 24.22.2.
`javascript/testdata/helpers-node.json` captures 19 actual bundled/customized
helper operations, including exact stdout and every written-file hash. The four
saved/disabled-style cases added for VM retirement also pass native comparisons.
The deployed LEDs script is included with controlled lighting replies; no
physical lighting call is dispatched by its predecessor capture or native check.
`javascript/testdata/environment-node.json` separately captures mutable environment
values through the same TS runner and a real native shell child, including
deletion, null, numeric and boolean values.

The filesystem append operation used by existing recovery helpers reuses
storage's `AppendContents`. Its CJS/ESM, Buffer, encoding and file-creation behavior
matches the captured Node result; the original 20 executor cases remain unchanged.

The original comparisons and focused native race tests passed before application
integration. They cover recursive image preparation, identity selection,
reference composition, video preparation, module caching, UTF-16, async behavior,
cached-helper replay, cancellation and admitted-callback settlement.

The standalone engine dependency passed the normal commit gate: 3,621 unit and
164 browser tests, native race/vet/filesystem, types, documentation and build.
All 116 tests in the image workflow, video render, generation references and
identity selection families passed their native helper checks, preserving their
existing assertions.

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

Remaining work includes complete source-review rounds, normal repository gates, removal of the replaced
Node evaluator, coordinated deployment and one brief production verification.

A same-binary `--javascript-module` utility entry is prepared before Core's
application startup. The intended integration runs each helper through the
existing registered process owner, so replacing Core can recover the original
helper result without repeating module-local filesystem effects. Focused utility
race checks passed for arguments, script inputs, working directory, nested JS and
shell children, output capture, exit codes and cancellation. All 116 helper
workflow assertions also passed through this entry point using the existing Core
fixture executable. This removes the separate helper-test executable and its
duplicate runtime setup. An actual Core-loss test through the existing native
process owner also passed: a helper held after a local append retained its process
identity and original result across Core's SIGKILL, without repeating the append.
The qualified M4.1 boundary at `9d9115f2` is now integrated. Nine unchanged public
playbook cases passed after wiring this process lifetime into `run()`, including
the original helper PID, append and result across Core replacement.

A tenth case exposed a separate root lifetime defect: a direct `playbook.js`
append was repeated when Core restarted while a shell helper was pending. A
retained root VM path now passes that case. It uses the same
Core executable and existing physical-call owner, with lazy native callback
preparation and responses over the existing process transport. It introduces no
application store or checkpoint format. All 14 public playbook cases and 15
physical transport checks passed after integrating `194135c3`. They retain the
original helper PID, root append, local VM state and post-`finish()` output across
Core loss. The utility race checks and relevant native integration race suite
also passed. The normal dependency gate, full integrated review round, remaining
Node evaluator retirement and release remain incomplete.

The module cancellation probe found that a child in a separate session could
outlive its helper. Helper requests now explicitly own their internally created
sessions; ordinary commands and terminals retain independent detached sessions.
Shared cleanup retains the helper's observed descendant identities through its
existing termination grace. The process and utility race suites pass, as do 51
actual pipe/application checks including helper cancellation, lost-owner cleanup
and the unchanged deliberately detached-process assertion. The same bounded
orphan checks fail against the preceding implementation. Unrelated sessions
remain alive. Final qualification remains pending.
