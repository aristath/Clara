# JavaScript playbook execution

M4.2 is complete in runtime revision `87f2f2dd`, integrated with M4.1 callbacks
and stream visibility. The TS predecessor is `0f30d6c1`. The exact integrated
source passed qualification and the shared production release described below.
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

## Retained processes and recovery

The same Core executable provides `--javascript-playbook` and
`--javascript-module` before application startup. These utility invocations do
not open application stores or start a supervisor. The existing physical-call
owner retains the root VM, unanswered callbacks and module process handles.
Replacing Core reconnects to those original processes and results; it does not
replay ordinary JavaScript filesystem effects or reconstruct the VM heap.

The original callback frame is retained before its checkpoint intent. Core loss
during lazy argument preparation can therefore resume that call in the surviving
VM. A checkpoint intent without its original retained frame remains uncertain.
Preparation errors preserve the original JavaScript exception without executing
its custom `toString()` outside the event loop.

A bounded progress window applies backpressure while leaving total console output
unlimited. Core retains the consumed offset before retiring acknowledged events.
Terminal results remain retained while their canonical publication recovers.

Module helpers explicitly own their internally created descendant sessions.
Shared process cleanup uses observed process identities; ordinary commands and
terminals preserve their independent detached-session behavior.

The Node VM evaluator and its closed executor/driver/action/model-loop graph are
removed. Their meaningful coverage now exercises the native owners and actual
application entry points. Native fixtures use the existing shared execution
types directly. Unused nested, activity, result, shell and calculation wrappers
are removed; their meaningful assertions exercise the native owners.

## Qualification evidence

Immutable predecessor captures retain their original source provenance:

- `javascript/testdata/orchestrator-node.json`: 21 cases through the actual pinned
  TS runner with Node 24.22.2, including the customized LEDs workflow with
  controlled lighting replies.
- `javascript/testdata/helpers-node.json`: 19 bundled/customized helper operations,
  exact stdout and written-file hashes, including saved and disabled styles.
- `javascript/testdata/environment-node.json`: mutable helper environments through
  the TS runner and a real native shell child, including deletion, null, numeric
  and boolean values.

All 116 image workflow, video render, generation-reference and identity-selection
helper assertions passed through the native module entry point. Public application
checks cover module resolution, root-local state, original process identity,
nonduplicated appends, lazy preparation, foreach results, accepted unawaited
helpers, failure publication and Core replacement. Native model checks retain
exact context serialization, retry markers, permissions and publication identity.
Bundled image/video workflows additionally cover starting frames, saved styles,
adapter ordering, provider settings, checkpoint reuse and generation counts.

The process transport preserves exact argv, replacement environments, binary
results, buffer-overflow facts, exit codes and cancellation. Filesystem operations
reuse shared storage, including append, symlink-parent and trailing-directory
semantics. Empty paths cannot select the working directory.

All four source reviews were clear on the unchanged integrated tree
`4d53dd1603bc0c7ca6a4dcf8c65ee1f323868ec6`, including an independent repeat
review after the final cleanup. The normal Node 24 gate passed 3,529 application
tests and 166 browser tests (two existing application skips and one browser skip),
plus native race/vet/filesystem, types and build checks.
Final qualification also corrected compaction source identity: the original
canonical message supplies the stored fingerprint, while a separate normalized
projection supplies model segments. Image/video store-and-scheduler regressions
prove that the accepted summary is saved once and subsequent ticks do not repeat
inference. The exact final source passed the normal gate.

## Remaining boundaries

The separate image-provider orchestration in `integrations/imagegen.ts` still
selects Node for custom JavaScript render scripts; the deployed image renderer is
Python. That physical executor belongs to M4.4. Bundled helper source rewrites
belong to M4.3, and the final queue/supervisor transfer belongs to M4.5. This
implementation does not claim a Node-free application.

## Production release

M4.2 is complete in runtime revision `87f2f2dd`. Release verification covers
root and module JavaScript, recursive helpers, shell commands, filesystem and
environment behavior, canonical completion and console delivery.
