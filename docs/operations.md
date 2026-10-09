# Operations and recovery

These commands describe the existing Clara host layout. They are not a generic
one-command installer. The production host is `clara.local`, checkout
`/var/home/aristath/clara`, with application builds/run commands inside the
`clara` toolbox. Run host `systemctl --user` commands as the service owner.

## Service ownership and boot

[clara-tui-window.service](../systemd/clara-tui-window.service) launches Ptyxis and
`npm start` in the toolbox; the TUI starts port 3000. It requires the toolbox
service and wants Postgres/auxiliary services. `clara.service` references in older
audits do not identify the current primary runtime.

[self-update.service](../systemd/self-update.service) runs the installed
`~/self-update.sh`, whose tracked template is
[scripts/clarabox-self-update.sh](../scripts/clarabox-self-update.sh). It refreshes
app repositories and builds them before the dependent stack starts. Its update
path includes hard resets and best-effort component builds; don't run it as a
read-only diagnostic or assume its completion proves every build succeeded.
Toolbox initialization can stop containers, so the unit orders independent
Postgres/search/tunnel services after it.

[clara-postgres.service](../systemd/clara-postgres.service) attaches Podman so
systemd observes exits, owns restart policy, and checks `pg_isready`. The TUI
wants database startup but stays alive through database recovery. URL summarizer,
Firefox MCP, browser search, inference router, CPU ASR, and B60 image/TTS have
independent services. Some units belong to separately installed repositories;
tracked templates alone are not proof of their effective configuration.

A read-only check on 2026-10-08 found the live checkout at `3a9cc571`, matching the
base commit of the local checkout. Local in-progress tool-job changes are
documented separately in [tool jobs](tool-jobs.md). The TUI, PostgreSQL, inference router, URL
summarizer, CPU ASR, and B60 TTS units were active. ASR reported resident
`Qwen3-ASR-0.6B`, CPU/Transformers, pinned revision
`5eb144179a02acc5e5ba31e748d22b0cf3e303b0`. This is a dated observation, not an
ongoing health guarantee or a release of these documentation changes.

## Read-only diagnosis

```sh
ssh clara.local
hostname
git -C /var/home/aristath/clara rev-parse HEAD
systemctl --user list-jobs
systemctl --user show clara-tui-window.service -p ActiveState -p SubState -p ExecStart
systemctl --user status clara-postgres.service inference-router.service
journalctl --user -u clara-tui-window.service -n 100 --no-pager
journalctl --user -u self-update.service -n 100 --no-pager
ss -ltn
curl --fail --max-time 5 http://127.0.0.1:8894/v1/asr
```

An empty app/model port during an active boot updater is different from a crashed
service. Check jobs, effective unit/drop-ins, process argv, and logs before acting.
Use authenticated `/api/health`, `/api/diagnostics`, `/api/pipe/status`, and provider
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
  -w /var/home/aristath/clara clara bash -lc 'npm ci && npm run build'
```

Complete the [development gate](development.md) before activation. Account for
active chat/queue/model/audio work before restarting. When deployment is authorized:

```sh
systemctl --user restart clara-tui-window.service
```

Then prove the effective unit/process started the intended build, authenticated
health/affected API behavior, and the web bundle actually served. Build success,
Git SHA, and running service status each prove different things. Inspect again
after the restart settles. Android packaging/install and model provisioners are
separate release operations; see their guides.

## Backup and restoration

[Storage](storage.md) enumerates independent owners. Use consistent SQLite backups
or stop writers; preserve user assets, workspace files, profile/edge/service keys,
and PostgreSQL memory. Restore with original identities and exact data ownership.
Do not reset a profile, regenerate box keys, purge uploads, or change memory scope
as a generic repair.

After restoration, verify database integrity, queued/interrupted work, login,
asset access, memory scope, Pipe pairing, and model/device readiness. A durable
phone command or notification stays pending until its own acknowledgement; an
HTTP 202 or live heartbeat does not prove completion.
