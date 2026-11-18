# Codebase Review Findings - 2026-05-08

> Historical 2026-05-08 code review. Paths, commands, findings, and acceptance evidence
> below are retained from that work and may reference removed subsystems.
> Use [current architecture](architecture.md), [development](development.md),
> and [operations](operations.md) for current implementation and deployment.

Status: committed review ledger for the architecture cleanup pass.

Principle: every confirmed issue is fixed in code and covered by validation where practical. This document is a review ledger, not a parking lot.

## Fixed Findings

1. Removed obsolete workflow/pipeline compatibility paths from runtime startup and storage.
2. Made declared JSON and template contracts fail loudly instead of repairing or silently leaving unresolved placeholders.
3. Removed hidden URL-summary fallback behavior; missing summaries remain missing.
4. Moved deterministic side effects out of core prompt steps.
5. Consolidated chat run history and task run state so task state lives in app SQLite task tables.
6. Replaced the accidental direct Postgres/pgvector memory backend with a Mem0 adapter backed by Postgres/pgvector.
7. Centralized memory and chat embeddings in `src/lib/server/embeddings.ts`.
8. Clarified `@/` workspace semantics and made app-owned scripts use `CLARA_APP_ROOT`.
9. Split shell-step execution, loop execution, and agent tool-context wiring out of the task execution engine.
10. Fixed task cancellation status propagation so cancelled runs emit and render as cancelled.
11. Made overlay, skills, agents, settings, and user-profile reads ignore only missing files; malformed or unreadable files now fail visibly.
12. Centralized API JSON body parsing so malformed JSON returns 400 instead of being silently replaced with `{}`.
13. Hardened shell, content, filesystem, browser, image, notification, chat-search, research, scratchpad, and contextual tool argument validation.
14. Tightened memory, user, session, scheduler, runs, assets, chat-embedding, browser, and debug activity API request validation.
15. Fixed empty embedding batches so they return `[]` without making an HTTP request.
16. Made post-run hook log discovery report non-missing filesystem errors instead of treating them as empty logs.
17. Removed skill content hashes from the public skill model and UI.
18. Removed English-biased lexical overlap from memory dedup reasoning; exact normalized match and semantic similarity remain the dedup gates.
19. Made URL-cache in-flight expiry a fixed stale window instead of coupling it to fetch and summary implementation constants.
20. Moved article-fetch artifacts out of a task-specific scratchpad default and into a global URL-cache artifact root.
21. Made the chat embedding indexer use the canonical chat content parser/display functions instead of duplicating message parsing.
22. Removed the scheduler's duplicate in-memory running set; durable work items and the abort guard now hold the two explicit runtime concerns.
23. Keyed live task streams by durable run id rather than task id.
24. Collapsed the task execution engine's recursive parameter train into explicit runtime and state objects.
25. Removed unused dependencies and added a direct cookie override so `npm audit --omit=dev` reports zero vulnerabilities.
26. Removed the old shared-workspace normalization shim; non-empty workspace settings are now literal.

## Current Review State

- Active source search finds no remaining workflow/pipeline runtime references outside documentation and rejection tests for old task-reference syntax.
- Active source search finds no `request.json()` usage in API routes outside the shared HTTP helper.
- Active source search finds no remaining object-to-string request coercions in API routes or built-in tool entry points.
- Active source search finds no `jsonrepair` or `@vitest/ui` references in active source/config.
- `npm audit --omit=dev` reports zero vulnerabilities.
- `npm run check:strict` and `npm test` pass after the latest fixes.

## Validation Commands

- `npm test -- src/lib/server/embeddings.test.ts`
- `npm test -- src/routes/api/sessions/[id]/messages/messages.test.ts`
- `npm test -- src/routes/api/sessions/[id]/session.test.ts`
- `npm test -- src/lib/server/instructions/agents.test.ts src/lib/server/instructions/skills.test.ts`
- `npm test -- src/routes/api/skills/skills.test.ts`
- `npm test -- src/routes/api/memory/memory.test.ts`
- `npm test -- src/lib/server/memory/mem0.test.ts`
- `npm test -- src/lib/server/core/users.test.ts`
- `npm test -- src/routes/api/users/users.test.ts`
- `npm test -- src/routes/api/activity/test/activity-test.test.ts`
- `npm test -- src/lib/server/tasks/post-run-hook.test.ts`
- `npm test -- src/routes/api/scheduler/scheduler.test.ts`
- `npm test -- src/routes/api/tasks/[id]/run/run.test.ts`
- `npm test -- src/lib/server/tools/content.test.ts src/lib/server/tools/shell.test.ts src/lib/server/tools/scratchpad-tools.test.ts`
- `npm test -- src/lib/server/tools/registry.test.ts src/lib/server/tools/tool-argument-validation.test.ts`
- `npm test -- src/routes/api/runs/runs.test.ts src/routes/api/runs/[id]/runs-id.test.ts src/routes/api/assets/assets.test.ts src/routes/api/chat-embeddings/index/chat-embeddings-index.test.ts`
- `npm test -- src/routes/api/activity/stream/activity-stream.test.ts src/routes/api/chat-embeddings/index/chat-embeddings-index.test.ts`
- `npm audit --omit=dev`
- `npm run check:strict`
- `npm test`
