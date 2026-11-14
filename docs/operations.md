# Operations and recovery

These commands describe the existing Clara host layout. They are not a generic
one-command installer. The production host is `clara.local`, checkout
`/var/home/aristath/clara`, with application builds/run commands inside the
`clara` toolbox. Run host `systemctl --user` commands as the service owner.

## Service ownership and boot

[clara.service](../systemd/clara.service) runs `.bin/core` directly as the
service owner. [clara-execution.service](../systemd/clara-execution.service)
starts the retained Go executor inside the toolbox before Core. They use private
mode-0600 `~/.clara/core.sock` and `~/.clara/execution.sock`. The application has
no Node listener or callback host. Inspect effective units and drop-ins before
assuming installed services match these templates.

Core owns public APIs, authentication, profiles, live connections, scheduling,
resource leases, device policy, codecs and canonical publication. Retained
execution owns physical processes, provider connections, JavaScript playbook
VMs and accepted results. A Core-only restart detaches observers and restores
those same outcomes and original storage/auth guards. Foreground model streams
owned by Core become interrupted on Core loss; accepted partial output remains.
Unfinished external effects are never automatically replayed.

Core has a 25-second connection-cleanup budget within its 30-second service stop
timeout. This is not a useful-work drain deadline. Full releases first stop new
admissions and drain accepted work with both private owners alive. The retained
executor has no service deadline that kills accepted work. Native full shutdown
uses the same ordering. Dormant continuation notices remain canonical pending
history but do not count as active execution; damaged inventories still prevent
a safe handover.

`.bin/core --run` uses the native supervisor to recover each role
independently. Production uses the two units instead. Node24 remains browser
asset/build/test tooling; it is not an application runtime requirement.

[self-update.service](../systemd/self-update.service) runs the installed
`~/self-update.sh`, whose tracked template is
[scripts/clarabox-self-update.sh](../scripts/clarabox-self-update.sh). It refreshes
app repositories and builds them before the dependent stack starts. Its update
path retains best-effort updates for independent components; don't run it as a
read-only diagnostic or assume its completion proves every build succeeded.
Clara alone builds fetched committed main in a disposable worktree before
fast-forwarding the live checkout and installing complete artifacts. Local
tracked edits and other branches are preserved. Every boot retries Clara's
build/install, including after a failure at an unchanged revision. Independent
component update policies remain unchanged.
The Clara build selects the installed Node24 executable before `npm ci --include=dev`; the
toolbox default Node may be older than Clara supports. Toolbox initialization can stop containers, so the unit orders independent
Search/tunnel services after it.

Core runs on the host and physical execution stays in the existing toolbox.
Both require ICU 78; media/audio helpers retain FFmpeg and PulseAudio-compatible
tools. Node/npm belong to asset building and tooling, not application startup.
Do not recreate the toolbox or remove runtimes used by independent services
merely to remove Clara's old Node application requirements.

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
systemctl --user status clara.service clara-execution.service inference-router.service
journalctl --user -u clara.service -u clara-execution.service -n 100 --no-pager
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

For browser build/tooling errors, use the supported Node24 toolchain and locked
dependencies. Native application startup needs built artifacts and its native
runtime libraries. For silent host audio, inspect selected input/output and use
[voice](voice.md) / [Jabra recovery](breathing.md#jabra-speak-510-output-recovery).

## Build and activate an authorized release

Verify the intended Git revision and clean/understood checkout first. Build in the
same toolbox and runtime environment that will execute the app:

```sh
podman exec --user aristath --env HOME=/var/home/aristath \
  -w /var/home/aristath/clara clara bash -lc \
  'export PATH="$HOME/.local/lib/clara-node-v24.22.2/bin:$PATH"; bash scripts/build.sh all'
```

If dependency manifests changed, install the locked build dependencies with `npm ci --include=dev`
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
wait for a run it is prevented from starting. Use the native playbook queue's existing
drain to freeze public queue/steering roots while accepted parents finish; do
not use that run-creation flag as the public deployment gate.
Through Core's protected Unix `/_clara/domains` endpoint,
send `{"domain":"execution-host","command":"quiesce-background"}` before stopping
the owners. This stops native recall warming, automation, thinking and SOUL admissions, drains accepted
autonomy/private-thought/follow-up/SOUL work and calendar writes while their execution
and MCP clients remain available. Quiesce notification
delivery separately. If the handover is abandoned before shutdown, use
`resume-background` and restore the separately paused admission/sender state.
A Core-only restart preserves the executor; a full release must quiesce these native services explicitly.

For native speech/voice releases, the same quiescence also stops new utterances
and waits for accepted recognition. Retain its original delivery until canonical
submission or explicit stale-target rejection; an authorization/storage outage
prevents a successful handoff. Check the execution owner's `audioState` alongside
physical-call and opaque application observations: accepted recordings, voice
deliveries and browser/phone speech streams must settle before replacing it.
Audio admission pauses reject new recording, host playback and speech replay;
status, explicit stop and existing focus renewal remain available. A Core-only
restart detaches from the native audio lifetime and does not interrupt it.

Autonomy, private thoughts, follow-ups and SOUL reviews run in Go Core. A Core-only replacement detaches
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
systemctl --user stop clara.service
# Capture final opaque observations from the still-live execution owner.
systemctl --user stop clara-execution.service
# Install the exact built artifacts and matching units.
systemctl --user daemon-reload
systemctl --user start clara-execution.service
# Restore the captured observations before starting Core.
systemctl --user start clara.service
```

The units start retained execution before Core; full shutdown stops Core before
the executor after accepted work and publication have settled. Keep private
callbacks alive during drain. Install both matching unit templates and reload
the user daemon when changing their ordering. Remove the retired Node unit and
any overrides that start it only during its coordinated first cutover.

For reversible execution admission, use `playbook-queue` command `drain` with the
actual `executionHost`, then `resume` with that same owner if abandoning the
handover. Hard application shutdown cannot be resumed. An independent live-run
admission pause remains independent. Public malformed chat input should reach
ordinary HTTP 400 validation after resumption, without starting real work.

The native launcher pauses public requests through `/_clara/connections` with
`{"command":"pause","application":true}`, then invokes private
`{"domain":"application-lifecycle","command":"drain"}`. Both private owners
remain available while it waits. No useful work is killed to manufacture idle.
A deployment operator must also wait for existing terminal/desktop sessions.

### Restart and rollback

For a full application release, the ordered commands above keep retained
execution alive until final observations are captured, then start its replacement
and restore those observations before Core. This also loads the matching native
execution binaries and browser assets. `systemctl --user restart clara.service` is a Go-only
operation: accepted physical actions keep their handles and clients reconnect. Do not use
that operation as a substitute for a coordinated full release when retained execution changes.

Rollback first quiesces/stops both application units and waits for their actual processes.
Restore the chosen versioned code and its matching unit templates, reload the
manager and start the services in their declared order. Restore code/config,
not user data or inference tuning. Existing formats and receipts remain valid;
there is no request-time TS fallback or new deployment backup scheme.

Choose a rollback revision that understands the current canonical records and
accepted checkpoints. In particular, a revision predating the standalone image
cutover cannot own app-reference attachments or pending image-app requests.
Preserve the original observation/auth handoff before starting the rollback Core,
just as for a forward release. Never clear pending work, restore older user data,
or run both dispatchers to make a rollback appear successful. If the target cannot
preserve the accepted state, keep its current owner and repair forward instead.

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
