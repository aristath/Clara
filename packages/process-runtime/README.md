# Process runtime

Owns direct argument-vector commands, shell commands and interactive Linux PTYs. Core supplies trusted command
context and retains authentication, tool presentation, and WebSocket delivery.

`npm run process:check` runs native race tests and vet. Core embeds direct
command execution and exposes its existing `--terminal-worker`, child-admission
and cleanup roles from the same executable. No separate process-runtime
command host is needed.

Each invocation receives one JSON request over a private pipe. Core acknowledges
the child’s identity before its command can execute; losing the admission pipe
starts no command. Commands return
separate stdout/stderr, exit status, signal and timeout/cancellation information.
Terminals stream output and accept input, resize and acknowledgement messages.
The existing browser terminal protocol is unchanged. Output pauses above 128 KiB
of unacknowledged text and resumes below 32 KiB. Commands retain their 8 MiB
per-stream capture safeguard; timeouts come from their application callers.
Terminal input waiting behind a blocked shell shares that 8 MiB safeguard;
overflow rejects the input and cleans up the owned session rather than growing
an unbounded queue.

Go callers use `Run` for direct argument-vector execution. Binary stdout can
stream into a caller-owned writer without UTF-8 conversion. These operations
share command admission, capture safeguards, deadlines and session cleanup;
writer failures stop and reap the owned process. Shell result strings retain
their existing decoding and result shape.
`Command.ReplaceEnv` supplies a complete child environment and resolves commands
using its search path. The default retains inherited-environment behavior.
Pipe requests can also supply `file`/`args`, `replaceEnv` and `maxBuffer` directly.
With `binary: true`, results carry base64 `stdoutBytes`/`stderrBytes` and an
overflow flag; ordinary shell result strings keep their existing shape.

EOF or cancellation stops the owned session, including terminal job-control
process groups. Deliberately detached sessions remain independent by default.
JavaScript helpers set `ownDescendantSessions` because their native runtime creates
internal child sessions that belong to the same helper. For those requests,
cleanup retains descendant identities through the existing termination grace,
so a parent exiting cannot orphan an observed child. A native owner lost after admission is followed only by native
cleanup using the recorded session identity. Commands are never automatically
replayed. Completed detached background commands retain normal shell behavior.
No command/session state is persisted.

Working-directory checks and process metadata reads use shared storage. PTY
allocation and terminal operations use [creack/pty](https://github.com/creack/pty).
Application terminal requests prepare an original workspace directory identity
in their execution environment. The worker checks and pins that directory before
admission. Source loss or substitution cannot fall back to HOME, and legitimate
workspace symlinks remain supported.

Playbook shell steps pass cancellation through to native execution and finish
cleanup before releasing their step. Interrupted shell steps need an explicit
`idempotent` resume policy before they can be repeated. Orchestrator `run()` calls
record admission in their step’s checkpoint before execution, preserve completed
outputs, and retain uncertain calls for inspection. Checkpoint publication uses
the existing Go playbook owner and shared durable storage, without another file
or execution ledger. Missing checkpoints on interrupted runs are errors rather
than permission to execute their commands again.
