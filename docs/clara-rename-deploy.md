# Clara Rename Deploy Inventory

This checklist covers the one-time live-device rename from Assistant to Clara.

## Paths

- Repo: `/home/aristath/assistant` -> `/home/aristath/clara`
- Data root: `~/.assistant` -> `~/.clara`
- TUI binary: `~/.assistant/bin/assistant-tui` -> `~/.clara/bin/clara-tui`
- Unicorn venv/vendor root: `~/.assistant/venvs` and `~/.assistant/vendor` -> `~/.clara/venvs` and `~/.clara/vendor`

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
- `assistant-tui@.service` -> `clara-tui@.service`
- `assistant-vnc.service` -> `clara-vnc.service`
- `assistant-novnc.service` -> `clara-novnc.service`

System services that reference the repo path also need reinstalling or editing:

- `unicorn-status.service`
- `unicorn-classic-setup.service`

After copying units, run daemon reloads for the relevant systemd scope and restart Clara plus the display services.

## Environment

Prefer the new names:

- `CLARA_BASE_URL`
- `CLARA_USER`
- `CLARA_USER_ID`
- `CLARA_DEFAULT_USER`
- `CLARA_APP_ROOT`
- `CLARA_DATA_DIR`

Live units and task definitions should be migrated to `CLARA_*` as part of the one-time live-device rename.

## Memory Backend

The new defaults are:

- collection: `clara_memories`
- PostgreSQL database: `clara_memories`
- PostgreSQL user: `clara`

If the existing live Mem0 data should be kept as-is, keep explicit settings pointing at the current database and collection. If the database is renamed, migrate PostgreSQL roles/database/tables before enabling the new defaults.

## Browser State

The app now uses `clara_user`, `clara.activeSessionId`, `clara.activeView`, and `clara.taskRunMode`. Clear or ignore old browser keys during the one-time migration.
