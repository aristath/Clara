# Operations and recovery

These commands describe the existing Clara host layout. They are not a generic
one-command installer. The production host is `clara.local`, checkout
`/var/home/aristath/clara`, with application builds/run commands inside the
`clara` toolbox. Run host `systemctl --user` commands as the service owner.

## Service ownership and boot

[clara.service](../systemd/clara.service) runs `.bin/core` directly as the service
owner. Its main PID is the public Go listener. It also orders the retained
[clara-execution.service](../systemd/clara-execution.service), running the same
Go binary with `--execution-provider` inside the toolbox. It wants/orders the temporary
[clara-legacy-core.service](../systemd/clara-legacy-core.service), which runs one
Node Core inside the toolbox on private `~/.clara/legacy-core.sock`. Go owner
queries use `~/.clara/core.sock`; both sockets have mode 0600. Go composes the
auth/profile, settings, identity, instructions, workspace, agenda, cooking and
conversation owners. Go also owns tool dispatch, live job registrations,
host-wide resource leases, supervision, cancellation and result settlement.
Go Core owns playbook admission, queue supervision and dispatch. The retained
native execution host composes the sole playbook writer, JavaScript VMs,
subprocesses, model transports and MCP leases through private mode-0600
`~/.clara/execution.sock`. Core replacement reattaches to those same accepted
calls. A full release drains useful work and canonical publication before
replacing that execution lifetime. Node retains the finite M5 background/device
capabilities; it no longer supervises playbooks or opens their execution store.
Generation/provider orchestration and cleanup scheduling remain native. Accepted
image-script and backend-deletion receipts survive Core replacement until their
canonical outcomes are acknowledged. See the [supervisor handoff](go-playbook-supervisor-handoff.md)
for implementation qualification and release status.
Go owns chat admission, foreground and isolated model requests, queue dispatch,
activity, transcript delivery and public subscriptions.
Its physical callback handles retain accepted invocations and raw outcomes
until the Go owner and result caller acknowledge canonical publication.
A Go-only restart never runs Node's explicit pre-start/stop/post-stop commands.
The execution and legacy units are static and are pulled in by Go, rather than
independently enabled. A Core-only restart must not restart the execution unit.
Full cutover must stop old execution ownership before starting its replacement;
the execution service has no deadline that kills useful accepted work.

Go drains ordinary HTTP and closes upgraded tunnels. A Go-only restart detaches
execution observers and checkpoints native state. The native execution host retains playbook handles and accepted outcomes for
reattachment; remaining finite Node device operations retain their original response. Go-owned model
connections do not survive Go process loss: foreground runs become interrupted
with accepted partial output preserved; unfinished isolated model exchanges remain
unknown and are never automatically repeated. A returned isolated-model completion
is retained before presentation, so local publication repair reuses that exact
answer. A physical Node replacement leaves Go-owned foreground models alive and
drains isolated-model receipts before replacing their job observer. Go Core has a
25-second shutdown budget within its 30-second service stop timeout. Node waits
for accepted playbooks to drain before starting its 25-second connection-cleanup
budget; its service stop timeout is unbounded. The retained execution service also
waits without a deadline that kills accepted work. A full release waits for useful
work and drains execution before stopping all three owners; a replaced connection
is not an application cancellation command.
Readiness comes from the authenticated application health contract through Go.
An unavailable legacy listener returns an unavailable response, not fake health.

Node still uses `~/.local/lib/clara-node-v24.22.2/bin/node`. Build with Node24 first
in `PATH` inside the toolbox. The Go host has no Node/container supervisor and
uses the existing JSON configuration and shared storage. Inspect effective units
and drop-ins before assuming templates match the running service.

[self-update.service](../systemd/self-update.service) runs the installed
`~/self-update.sh`, whose tracked template is
[scripts/clarabox-self-update.sh](../scripts/clarabox-self-update.sh). It refreshes
app repositories and builds them before the dependent stack starts. Its update
path includes hard resets and best-effort component builds; don't run it as a
read-only diagnostic or assume its completion proves every build succeeded.
The Clara build selects the installed Node24 executable before `npm ci`; the
toolbox default Node may be older than Clara supports. Toolbox initialization can stop containers, so the unit orders independent
Search/tunnel services after it.

URL summarizer, Firefox MCP, browser search, inference router, CPU ASR, and image/TTS
have independent services. Some units belong to separately installed repositories;
tracked templates alone are not proof of their effective configuration.

A read-only check on 2026-10-08 found the live checkout at `3a9cc571`, matching the
base commit of the local checkout. Local in-progress tool-job changes are
documented separately in [tool jobs](tool-jobs.md). Clara, PostgreSQL, inference router, URL
summarizer, CPU ASR, and B60 TTS units were active. ASR reported resident
`Qwen3-ASR-0.6B`, CPU/Transformers, pinned revision
`5eb144179a02acc5e5ba31e748d22b0cf3e303b0`. This is a dated observation, not an
ongoing health guarantee or a release of these documentation changes.

The recognition configuration recorded on 2026-10-16 used resident `Qwen3-ASR-1.7B` on CPU,
pinned at `7278e1e70fe206f11671096ffdd38061171dd6e5`; TTS used
Qwen3-TTS model with Vivian speaking English and natural-language delivery controls. See [voice](voice.md).

## Read-only diagnosis

### Intel GPU telemetry

The [Go telemetry owner](../packages/system-telemetry) collects host CPU, RAM,
GPU and temperature readings inside Go Core. It shares samples for 1.5 seconds
and isolates unavailable sources. The execution host supplies its current private-
inference activity; Go retains that fact for the native sample and serves the
authenticated metrics API. Remaining Node callers use this same owner.

The B60's device-wide engine counters require a root caller in Intel Sysman.
The host [clara-intel-metrics.service](../systemd/clara-intel-metrics.service)
runs only the root-owned [collector](../scripts/clara-intel-metrics.py), with its
capabilities limited to `CAP_PERFMON`. It publishes a complete JSON sample every
two seconds to `/run/clara/gpu-metrics.json` using atomic replacement. The unit
starts at boot and logs changes in collection failures to the journal.

Install or update it on the host after deploying collector changes:

```sh
sudo bash /var/home/aristath/clara/scripts/install-intel-metrics.sh
systemctl status clara-intel-metrics.service
cat /run/clara/gpu-metrics.json
```

The installer requires the host's existing Intel Level Zero libraries. It installs
root-owned copies outside the user-writable checkout. Clara remains unprivileged;
its existing toolbox host mount exposes the file at
`/run/host/run/clara/gpu-metrics.json`. Directory/file ownership makes it read-only
to Clara without changing or recreating the container. Native host installations
read `/run/clara/gpu-metrics.json`; `intelMetricsPaths` in [runtime settings](../data/runtime.json) lists the paths.

Samples older than six seconds, invalid samples, and collection failures produce
an unavailable load with a diagnostic reason in the API and meter tooltip. Fresh
VRAM readings can still come from the unprivileged helper when the collector is
unavailable; partial process activity is not presented as device-wide GPU load.
The helper also consumes the published host sample, allowing an already-running
Core build to receive the new device-wide readings without a restart. The updated
Core reader accesses the file directly after its next ordinary restart.

Each telemetry source is isolated: a broken GPU probe or missing counter does not
discard healthy GPU, CPU or RAM readings. Collection deadlines keep a stalled
source from holding up the complete response, and subsequent polls retry it.
Invalid Intel counters affect only their own device or field; timestamp validation
and the requirement for device-wide GPU activity remain in place.

The bottom bar polls every two seconds after a request completes and retries after
network failures or its five-second request timeout. The text readouts retain their
last valid value. Missing readings display `~` before that value, with a dotted
underline and a tooltip giving the last update time. A reading that has never
received data displays `—` in a neutral colour. These are recoverable states, not
zero usage. Valid readings, including an idle zero, automatically clear the stale
state. Text remains visible on narrow screens.

Values use green (low), amber (mid), orange (high), and red (critical). The mid,
high, and critical bands start at 50/80/95% for usage, 60/80/95°C for CPU,
60/75/85°C for GPU, and 50/65/80°C for RAM. Bands follow the rounded displayed
value. These are display thresholds, not hardware shutdown limits; each tooltip
includes the bands, and screen readers receive the level alongside the value.
Memory tooltips retain used/total GiB. CPU and RAM temperatures show the hottest
available package/core or DIMM sensor; GPU temperature is the core/edge sensor.
Unsupported, unreadable or implausible sensors remain unavailable and do not
suppress healthy measurements. No additional sensor daemon is required.

### Host and services

```sh
ssh clara.local
hostname
git -C /var/home/aristath/clara rev-parse HEAD
systemctl --user list-jobs
systemctl --user show clara.service -p ActiveState -p SubState -p ExecStart
systemctl --user status clara.service clara-legacy-core.service inference-router.service
journalctl --user -u clara.service -u clara-legacy-core.service -n 100 --no-pager
journalctl --user -u self-update.service -n 100 --no-pager
ss -ltn
curl --fail --max-time 5 http://127.0.0.1:8894/v1/asr
```

An empty app/model port during an active boot updater is different from a crashed
service. Check jobs, effective unit/drop-ins, process argv, and logs before acting.
Use authenticated `/api/health`, `/api/diagnostics`, `/api/mobile/status`, and provider
health/model metadata to distinguish process liveness from dependency readiness.
Login with the normal client or load the service credential inside a local probe;
do not copy tokens into command arguments or documentation. Router control and
model loading belong to the inference service, not Core.

For native-module errors, compare Node in the toolbox with the Node that installed
`node_modules`. For silent host audio, inspect selected input/output and use
[voice](voice.md) / [Jabra recovery](breathing.md#jabra-speak-510-output-recovery).

## Build and activate an authorized release

Verify the intended Git revision and clean/understood checkout first. Build in the
same toolbox and runtime environment that will execute the app:

```sh
podman exec --user aristath --env HOME=/var/home/aristath \
  -w /var/home/aristath/clara clara bash -lc 'npm run build'
```

If dependency manifests changed, install the locked dependencies with `npm ci`
in that same container before building. Complete the [development gate](development.md)
before activation. Account for
active chat/queue/model/audio work before restarting. Include private
Go Core media-processing invocations and their ffmpeg/ffprobe children in the idle
check; HTTP uploads can process media independently of chat runs.
Check the execution host's existing active-operation observations for uploads,
codec calls and retained media publication. The private media `activity` query
also reports active Go media HTTP requests; wait for both counts to reach zero.
For native terminal/desktop releases, pause new upgrades through the protected
Unix `/_clara/connections` endpoint using `{"command":"pause"}`. Its `state`
command reports actual terminal and desktop request counts from the server's
existing connection registry. Existing sessions keep running; wait for both
counts to reach zero before stopping their owners. The retained execution server
exposes the same control for its native terminal endpoint. Use `resume` on both
owners if abandoning the handover. Do not terminate useful sessions to create an
idle window. The first M5.8 cutover must pause the predecessor's actual Node
upgrade router instead, retaining its original listeners and existing sessions
until its live WebSocket inventory is empty; that predecessor has no native
connection-control endpoint.
For full releases from M5.1 onward, let accepted parents/effects settle while
queue dispatch remains available. The live-run `stop-admission` flag alone does
not close public queue admission: a new queued request can be accepted and then
wait for a run it is prevented from starting. Use the native helper's existing
drain to freeze public queue/steering roots while accepted parents finish; do
not use that run-creation flag as the public deployment gate.
Through Core's protected Unix `/_clara/domains` endpoint,
send `{"domain":"execution-host","command":"quiesce-background"}` before stopping
the owners. This stops native recall warming, automation, thinking and SOUL admissions, drains accepted
autonomy/private-thought/follow-up/SOUL work and calendar writes while their execution
and MCP clients remain available. Quiesce notification
delivery separately. If the handover is abandoned before shutdown, use
`resume-background` and restore the separately paused admission/sender state.
A legacy-only stop does not quiesce these native services.

For native speech/voice releases, the same quiescence also stops new utterances
and waits for accepted recognition. Retain its original delivery until canonical
submission or explicit stale-target rejection; an authorization/storage outage
prevents a successful handoff. Check the execution owner's `audioState` alongside
physical-call and opaque application observations: accepted recordings, voice
deliveries and browser/phone speech streams must settle before replacing it.
Audio admission pauses reject new recording, host playback and speech replay;
status, explicit stop and existing focus renewal remain available. A Core-only
restart detaches from the native audio lifetime and does not interrupt it.

Autonomy, private thoughts, follow-ups and SOUL reviews run in Go Core. The remaining Node
helper must not start their retired coordinators. A Core-only replacement detaches
native observers and resumes accepted background chats through the unchanged
execution owner; replacing that owner requires the full drain and observation
handoff above.

Distinguish idle supervisor handles from unsettled mutations. Require empty
canonical work and physical receipt inventories before retiring old owners;
preserve every accepted payload or pending result. Transfer the existing opaque
observations, including positive filesystem/calendar guards, to a replacement
execution owner before starting Core. See the
[first-cutover procedure](go-automation-runtime-handoff.md#first-production-cutover).

After that quiescence, activate the matching units in their declared order:

```sh
systemctl --user stop clara-legacy-core.service clara.service
# Capture final opaque observations from the still-live execution owner.
systemctl --user stop clara-execution.service
# Install the exact built artifacts and matching units.
systemctl --user daemon-reload
systemctl --user start clara-execution.service
# Restore the captured observations before starting Core.
systemctl --user start clara.service clara-legacy-core.service
```

The units start retained execution before Go Core, then the Node callback host;
shutdown reverses that order. Keep Go's stores and Node's private callback
listener alive until accepted work has settled. Install all three matching unit
templates and reload the user daemon when changing this ordering. Node shutdown
stops admissions and drains useful playbook work before closing its callback
listener and integrations. A Go-only restart reattaches to the retained native
execution lifetime and remaining Node physical invocations; it does not preserve
Go-owned foreground model connections. Automation model requests retain their
original physical identity in the native provider, and calendar synchronization
reconciles accepted remote writes against its existing pending link. Both services
start directly in Go Core; restarting the legacy Node host does not stop them.
A ready replacement legacy helper can restore its predecessor's helper-scoped
playbook/chat drain. It cannot reopen an actual Core shutdown or clear an
independent operator admission pause. Include public admission in release proof:
malformed chat input should reach ordinary HTTP 400 validation, without admitting
real work, rather than return a drain-related 503.

The host and retained execution toolbox both need ICU 78's `libicui18n`, `libicuuc`
and `libicudata` runtime libraries. Provision them before activating the native
execution owner; the toolbox's older ICU alone is insufficient. They can coexist
with ICU 77. Compilation does not prove this runtime dependency is available.

Then prove the effective unit/process started the intended build, authenticated
health/affected API behavior, and the web bundle actually served. Build success,
Git SHA, and running service status each prove different things. Perform this one brief verification after the restart settles, including the
affected capability and served artifact, then stop when it passes. Android packaging/install and model provisioners are
separate release operations; see their guides.

### Restart and rollback

For a full application release, the ordered commands above keep retained
execution alive until final observations are captured, then start its replacement
and restore those observations before Core. This also loads the matching native
execution and TS builds. `systemctl --user restart clara.service` is a Go-only
operation: accepted physical actions keep their handles and clients reconnect. Do not use
that operation as a substitute for activating a changed legacy build.

Rollback first quiesces/stops all three units and waits for their actual processes.
Restore the chosen versioned code and its matching unit templates, reload the
manager and start the services in their declared order. Restore code/config,
not user data or inference tuning. Existing formats and receipts remain valid;
there is no request-time TS fallback or new deployment backup scheme.

## Backup and restoration

[Storage](storage.md) enumerates independent owners. Stop writers while copying
mutable file records. The independent URL summarizer still uses SQLite; use its
backup API or stop that service before copying its database and sidecars. Preserve
user assets, workspace files, profile/edge/service keys,
and the active Markdown memory collection. Retain historical PostgreSQL backups
when needed; they are not the runtime memory authority. Restore with original
identities and exact data ownership.
Do not reset a profile, regenerate box keys, purge uploads, or change memory scope
as a generic repair.

After restoration, verify database integrity, queued/interrupted work, login,
asset access, memory scope, wrapper pairing, and model/device readiness. A durable Core action remains pending until its own outcome is recorded; an
HTTP 202 or live heartbeat does not prove completion.

For centralized memory retrieval, deploy `songya-web.service` before a Clara
revision that consumes `/api/recall`. The service normally listens on port 8664
and shares the registered Songya store. Verify the running revision, recall API,
effective retrieval settings and served assets. Clara's default local service URL
is `http://127.0.0.1:8664`; configure `songyaBaseUrl` for another location.
