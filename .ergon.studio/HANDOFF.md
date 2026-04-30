# Handoff

## Completed this session
- Built overlay system for `~/.assistant/` user overrides
- Created overlay.ts with mergeFileLists() and deepMerge()
- Updated all 5 loaders (settings, agents, skills, workflows, databases)
- Fixed bug: deleteDatabase no longer removes core files
- Type check: 0 errors. Build: passes.
- Committed (98d815c)

## In progress
- None

## Decisions pending
- None

## Start here next session
- Test: put override files in `~/.assistant/` and verify they work
- Optional: migrate existing data to overlay dir (user will handle manually)

## Watch out for
- Core files are read-only; all writes go to `~/.assistant/`
- 5-second cache on file list merges; invalidated on save/delete
