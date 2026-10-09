# Clara Rename Deploy Inventory

> Historical one-time rename/deployment plan. Paths, commands, findings, and acceptance evidence
> below are retained from that work and may reference removed subsystems.
> Use [current architecture](architecture.md), [development](development.md),
> and [operations](operations.md) for current implementation and deployment.

This checklist covers the one-time live-device rename from Assistant to Clara.

## Paths

- Repo: `/home/aristath/assistant` -> `/home/aristath/clara`
- Data root: `~/.assistant` -> `~/.clara`

Use `rsync -a` or `mv` after stopping the app. Preserve:

- `app.sqlite`
- `users/`
- `shared/`
- `tasks/`
- `agents/`
- `skills/`
- `assets/`
- `run-logs/`
- model/tool caches that are expensive to rebuild

## Services

Install/rename the user services together so dependencies stay aligned:

- `assistant.service` -> `clara.service`

After copying units, run daemon reloads for the relevant systemd scope and restart Clara plus current peripheral services.

## Memory Backend

The new defaults are:

- collection: `clara_memories`
- PostgreSQL database: `clara_memories`
- PostgreSQL user: `clara`

If the existing live Mem0 data should be kept as-is, keep explicit settings pointing at the current database and collection. If the database is renamed, migrate PostgreSQL roles/database/tables before enabling the new defaults.

## Browser State

The app now uses `clara_user`, `clara.activeSessionId`, `clara.activeView`, and `clara.taskRunMode`. Clear or ignore old browser keys during the one-time migration.
