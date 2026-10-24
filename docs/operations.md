# Operations and recovery

These commands describe the existing Clara host layout. They are not a generic
one-command installer. The production host is `clara.local`, checkout
`/var/home/aristath/clara`, with application builds/run commands inside the
`clara` toolbox. Run host `systemctl --user` commands as the service owner.

## Service ownership and boot

[clara.service](../systemd/clara.service) runs `build/index.js` in the toolbox
without interactive stdin or a graphical-session dependency. It requires the
toolbox service, wants Postgres/auxiliary services, and starts at the user manager's
default target. It explicitly signals and waits for the container process during
shutdown so a replacement cannot leave an orphan on port 3000. The server drains
its queue, tool-job supervision, host audio, mobile web access, and HTTP resources on SIGTERM;
shutdown has a 25-second deadline inside the unit's 30-second stop timeout.

This is the headless service template supplied by this branch. Existing desktop
installations need the migration below; inspect the effective installed unit
before treating a tracked template as the active runtime.

[self-update.service](../systemd/self-update.service) runs the installed
`~/self-update.sh`, whose tracked template is
[scripts/clarabox-self-update.sh](../scripts/clarabox-self-update.sh). It refreshes
app repositories and builds them before the dependent stack starts. Its update
path includes hard resets and best-effort component builds; don't run it as a
read-only diagnostic or assume its completion proves every build succeeded.
Toolbox initialization can stop containers, so the unit orders independent
Postgres/search/tunnel services after it.

[clara-postgres.service](../systemd/clara-postgres.service) attaches Podman so
systemd observes exits, owns restart policy, and checks `pg_isready`. Clara
wants database startup but stays alive through database recovery. URL summarizer,
Firefox MCP, browser search, inference router, CPU ASR, and B60 image/TTS have
independent services. Some units belong to separately installed repositories;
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

## Tool-job storage cutover

Installations still using SQLite tool jobs require the explicit
[tool-job migration](tool-job-storage.md) before starting file-backed runtime code.
Already migrated installations do not repeat cutover on every release. Stop writers only after Clara's current work finishes;
retain the original SQLite sources and keep the startup migration hold until
verification succeeds. The guide covers rehearsal, commands, and rollback after
new file-backed writes.

## Read-only diagnosis

### Intel GPU telemetry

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
read `/run/clara/gpu-metrics.json`; `CLARA_INTEL_METRICS_PATH` can override the path.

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
systemctl --user status clara-postgres.service inference-router.service
journalctl --user -u clara.service -n 100 --no-pager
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
active chat/queue/model/audio work before restarting. When deployment is authorized:

```sh
systemctl --user restart clara.service
```

Then prove the effective unit/process started the intended build, authenticated
health/affected API behavior, and the web bundle actually served. Build success,
Git SHA, and running service status each prove different things. Perform this one brief verification after the restart settles, including the
affected capability and served artifact, then stop when it passes. Android packaging/install and model provisioners are
separate release operations; see their guides.

## Migrate an existing desktop installation

Build and qualify the intended release before changing supervision. Preserve
custom environment/override settings when installing the new Core unit. During
the authorized activation, disable the old window launcher and stop its container
process before enabling the standalone server:

```sh
(
set -e
systemctl --user disable --now clara-tui-window.service
podman exec --user aristath -w /var/home/aristath/clara clara \
  bash scripts/stop-legacy-clara.sh
install -m 644 systemd/clara.service ~/.config/systemd/user/clara.service
install -m 644 systemd/self-update.service ~/.config/systemd/user/self-update.service
systemctl --user daemon-reload
systemctl --user enable --now clara.service
)
```

[The migration cleanup](../scripts/stop-legacy-clara.sh) sends SIGTERM and waits up
to 25 seconds for the old Node process to exit. It then sends SIGKILL if needed
and waits up to five more seconds. An already stopped process succeeds; a signal
or verification failure stops the command block before Core is enabled. The Core
unit no longer opens a desktop window. Open `/app/overview` in a browser; Android continues to
load the server-hosted web UI through device-bound browser authentication.

## Backup and restoration

[Storage](storage.md) enumerates independent owners. Use consistent SQLite backups
or stop writers; preserve user assets, workspace files, profile/edge/service keys,
and the active Markdown memory collection. Retain historical PostgreSQL backups
when needed; they are not the runtime memory authority. Restore with original
identities and exact data ownership.
Do not reset a profile, regenerate box keys, purge uploads, or change memory scope
as a generic repair.

After restoration, verify database integrity, queued/interrupted work, login,
asset access, memory scope, wrapper pairing, and model/device readiness. A durable Core action remains pending until its own outcome is recorded; an
HTTP 202 or live heartbeat does not prove completion.
