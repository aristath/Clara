# Handoff

## Current state
- Branch: `main`, up to date with `origin/main`
- Working tree: clean
- Latest commit: `ace1d6f` — Support JSON output for shell and tool task steps

## Completed
- Project rename: "assistant" → "Clara" ✅ (all source code, env vars, paths, DB names, systemd, package.json, UI text, docs)
- Overlay system for `~/.clara/` user overrides ✅
- Avatar kiosk app (`apps/avatar-kiosk/`) with systemd service ✅
- Task system: execution engine, tools, definitions, markdown parsing, step output, validation ✅
- Memory: dedup, direct ID query tool, caller-scoped filters ✅
- Chat UX: tool traces, scrolling, default naming ✅

## In progress
- Nothing actively in progress

## Start here next session
- Depends on what the user wants to tackle next

## Watch out for
- Core files are read-only; all writes go to `~/.clara/`
- 5-second cache on file list merges; invalidated on save/delete
- `role: "assistant"` is the OpenAI protocol role — must never be renamed
- `X-Assistant-Message-Id` HTTP header is part of the API contract — must not change
- `assistantBaseUrl` is a Telegram config field name — must not change (breaking for existing configs)
