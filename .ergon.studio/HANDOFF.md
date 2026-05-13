# Handoff

## Completed this session
- Built overlay system for `~/.assistant/` user overrides
- Created overlay.ts with mergeFileLists() and deepMerge()
- Updated all 5 loaders (settings, agents, skills, workflows, databases)
- Fixed bug: deleteDatabase no longer removes core files
- Type check: 0 errors. Build: passes.
- Committed (98d815c)

## In progress
- Project rename: "assistant" → "Clara"

## Decisions pending
- None

## Start here next session
- Execute the rename plan below (Phase 7)

## Watch out for
- Core files are read-only; all writes go to `~/.assistant/`
- 5-second cache on file list merges; invalidated on save/delete

---

# Rename Plan: "assistant" → "Clara"

## Rules

- **DO NOT** rename `role: "assistant"` — OpenAI protocol role, must not change
- **DO NOT** rename the project folder `assistant/` — user will rename manually
- **DO NOT** rename Python venv paths (`~/.assistant/venvs/`) — hardware daemon uses them
- **DO NOT** rename absolute paths to `/home/aristath/assistant/` — systemd, hardware scripts
- **DO NOT** rename `.agents/` — opencode agent config
- **DO NOT** rename `assistantBaseUrl` in TelegramConfig — it's a config field name, changing it breaks existing configs
- Replace `ASSISTANT_*` env vars → `CLARA_*` ✅ done (all source code, hardware, clients, systemd)
- Replace `~/.assistant/` paths → `~/.clara/` ✅ done (source code, hardware, systemd, docs)
- Replace `assistant.service` → `clara.service`
- Replace `assistant_memories` → `memories` (collection, DB name)
- Replace `assistant` Postgres user → `clara`
- Replace UI "Assistant" → "Clara"
- Replace `"name": "assistant"` in `package.json` → `"clara"`
- Replace MCP client name `"assistant"` → `"clara"`
- Replace "Assistant" in user-facing text (notifications, messages) → "Clara"
- Replace "Assistant" in model-facing text (compaction, search display) → "Clara"
- Replace prose "assistant" → "Clara" in task/skill Markdown files
- Replace `~/assistant/scripts/` and `~/assistant/.venv-openjourney/bin/python` in `data/skills/imagegen/SKILL.md` → `~/clara/`

## Execution order

### 1. Foundation: paths & env vars

**`src/lib/server/core/paths.ts`**
- `ASSISTANT_DIR` → `CLARA_DIR`
- `~/.assistant` → `~/.clara`

**`src/lib/server/core/users.ts`**
- `ASSISTANT_USER_ID` → `CLARA_USER_ID`
- `ASSISTANT_DEFAULT_USER` → `CLARA_DEFAULT_USER`

**`src/lib/server/core/workspace.ts`**
- Import `CLARA_DIR` instead of `ASSISTANT_DIR`
- `ASSISTANT_DATA_DIR` → `CLARA_DATA_DIR`

**`src/lib/server/core/app-root.ts`**
- `ASSISTANT_APP_ROOT` → `CLARA_APP_ROOT`

### 2. Overlay directory

**`src/lib/server/core/overlay.ts`**
- `OVERLAY_DIR = join(homedir(), ".assistant")` → `~/.clara`

### 3. Shell execution (env vars injected into tasks)

**`src/lib/server/tools/shell.ts`**
- Import `CLARA_DIR` instead of `ASSISTANT_DIR`
- `ASSISTANT_USER_ID` → `CLARA_USER_ID`
- `ASSISTANT_DATA_DIR` → `CLARA_DATA_DIR`
- `ASSISTANT_APP_ROOT` → `CLARA_APP_ROOT`

**`src/lib/server/tasks/shell-step.ts`**
- Import `CLARA_DIR` instead of `ASSISTANT_DIR`
- `ASSISTANT_USER_ID` → `CLARA_USER_ID`
- `ASSISTANT_DATA_DIR` → `CLARA_DATA_DIR`
- `ASSISTANT_APP_ROOT` → `CLARA_APP_ROOT`

**`src/lib/server/tasks/definitions.ts`**
- Import `CLARA_DIR` instead of `ASSISTANT_DIR`
- `ASSISTANT_DIR` → `CLARA_DIR` (in import and usage)

### 4. Database defaults

**`src/lib/server/memory/mem0/config.ts`**
- `DEFAULT_COLLECTION = "assistant_memories"` → `"memories"`
- `DEFAULT_PG_DATABASE = "assistant_memories"` → `"memories"`
- `DEFAULT_PG_USER = "assistant"` → `"clara"`

**`src/lib/settings-form.ts`**
- `collectionName: "assistant_memories"` → `"memories"`

**`src/lib/components/SettingsModal.svelte`**
- `mem0CollectionName = $state("assistant_memories")` → `"memories"`
- `mem0VectorStoreConfigPlaceholder` string: `"user":"assistant"` → `"user":"clara"`, `"dbname":"assistant_memories"` → `"dbname":"memories"`
- Input placeholder: `"assistant_memories"` → `"memories"`
- Workspace input placeholder: `"~/.assistant/users/user-1"` → `"~/.clara/users/user-1"`

### 5. Systemd

**`systemd/unicorn-status.service`**
- `assistant.service` → `clara.service` (lines 3, 4)
- Description: "Assistant Unicorn HAT" → "Clara Unicorn HAT"

### 6. UI branding

**`src/lib/components/AppSidebar.svelte`**
- `Assistant` → `Clara` (brand text, line 64)

**`src/routes/+page.svelte`**
- `Assistant` → `Clara` (mobile title, line 181)

### 7. Package & config

**`package.json`**
- `"name": "assistant"` → `"name": "clara"`

**`settings.example.json`**
- `"workspace": "~/.assistant"` → `"~/.clara"`

### 8. MCP client name

**`src/lib/server/integrations/mcp.ts`**
- `name: "assistant"` → `name: "clara"`

### 9. Data directory references in app-db

**`src/lib/server/core/app-db/index.ts`**
- Import `CLARA_DIR` instead of `ASSISTANT_DIR`

### 10. Summarizer cache dir

**`src/lib/server/content/extractive-summarizer.ts`**
- `ASSISTANT_SUMMARIZER_MODEL` → `CLARA_SUMMARIZER_MODEL`
- `ASSISTANT_TRANSFORMERS_CACHE` → `CLARA_TRANSFORMERS_CACHE`
- `DEFAULT_CACHE_DIR`: `~/.assistant/models/transformers` → `~/.clara/models/transformers`

### 11. Telegram bridge env var

**`src/lib/server/integrations/telegram.ts`**
- `ASSISTANT_BASE_URL` → `CLARA_BASE_URL` (env var only — `assistantBaseUrl` config field stays)

### 12. Telegram bridge user-facing text

**`src/lib/server/integrations/telegram-bridge.ts`**
- `Assistant error:` → `Clara error:` (line 65)
- `Assistant chat request failed` → `Clara chat request failed` (line 82)
- `Assistant response started` → `Clara response started` (line 85)
- `Stopped the active assistant run.` → `Stopped the active Clara run.` (line 103)
- `No active assistant run is attached` → `No active Clara run is attached` (line 106)
- `Assistant bridge status:` → `Clara bridge status:` (line 129)
- `assistantBaseUrl:` → `claraBaseUrl:` (line 134 — display text only, field name unchanged)
- `Assistant bridge error:` → `Clara bridge error:` (line 237)
- `Remote assistant bridge` → `Remote Clara bridge` (line 115)

### 13. Chat UI notifications

**`src/lib/components/Chat.svelte`**
- `"Assistant failed"` → `"Clara failed"` (line 258)
- `"Assistant finished"` → `"Clara finished"` (line 267)

### 14. Browser panel tooltip

**`src/lib/components/BrowserPanel.svelte`**
- `"Assistant browser VNC"` → `"Clara browser VNC"` (line 125)

### 15. Chat compaction / search display text

**`src/lib/server/chat/compaction.ts`**
- `"Assistant"` → `"Clara"` in `compactableLine` function (line 53)

**`src/lib/server/chat/search.ts`**
- `"Assistant"` → `"Clara"` in `buildContextSnippet` function (line 261)

### 16. Tool descriptions

**`src/lib/server/tools/scratchpad.ts`**
- Tool description: `~/.assistant/users/<user>/scratchpad` → `~/.clara/users/<user>/scratchpad` (line 21)

### 17. Task definitions (runtime code + prose)

**`data/tasks/post-run-retrospective.md`**
- `process.env.ASSISTANT_DATA_DIR` → `process.env.CLARA_DATA_DIR`
- `join(homedir(), ".assistant")` → `join(homedir(), ".clara")`

**`data/tasks/soul-update.md`** (342 lines — all prose "assistant" → "Clara")
- Line 5: `description: "Use accumulated chat reactions to conservatively update the assistant identity file when warranted."` → `"Clara identity file"`
- Line 65: `"an AI assistant's past responses"` → `"Clara's past responses"`
- Line 97: `"an AI assistant"` → `"Clara"`, `"assistant's identity file"` → `"Clara's identity file"`
- Line 146: `"the AI assistant's SOUL.md"` → `"Clara's SOUL.md"`
- Line 158: `"the assistant's core identity"` → `"Clara's core identity"`
- Line 160: `"the assistant's alignment"` → `"Clara's alignment"`
- Line 234: `"an AI assistant's SOUL.md"` → `"Clara's SOUL.md"`
- Line 236: `"who the assistant is"` → `"who Clara is"`

**`data/tasks/chat-memory-review.md`**
- "assistant opinions" → "Clara's opinions"

**`data/skills/create-skill/SKILL.md`**
- description: `"teaches the assistant"` → `"teaches Clara"`
- `~/.assistant/skills/` → `~/.clara/skills/` (throughout, lines 31, 56, 57)

**`data/skills/imagegen/SKILL.md`**
- `~/assistant/scripts/imagegen.py` → `~/clara/scripts/imagegen.py`
- `~/assistant/.venv-openjourney/bin/python` → `~/clara/.venv-openjourney/bin/python`

### 18. Docs

**`README.md`**
- Title: `# Assistant` → `# Clara`

**`docs/README.md`**
- Title: `# Assistant Documentation` → `# Clara Documentation`
- Directory map: `assistant/` → `clara/` (top-level folder)

**`docs/configuration.md`**
- All `~/.assistant/` → `~/.clara/`
- `ASSISTANT_SUMMARIZER_MODEL` → `CLARA_SUMMARIZER_MODEL`
- `ASSISTANT_TRANSFORMERS_CACHE` → `CLARA_TRANSFORMERS_CACHE`
- `workspace: "~/.assistant/users/user-1"` → `"~/.clara/users/user-1"`
- `collectionName: "assistant_memories"` → `"memories"`
- `"user": "assistant"` → `"user": "clara"`
- `"dbname": "assistant_memories"` → `"dbname": "memories"`
- Profile paths section: `~/.assistant/` → `~/.clara/`
- `~/.assistant/agents` → `~/.clara/agents`
- `~/.assistant/skills` → `~/.clara/skills`
- `~/.assistant/tasks` → `~/.clara/tasks`
- "assistant-owned behavior" → "Clara-owned behavior"

**`docs/architecture.md`**
- All `~/.assistant/` → `~/.clara/`
- `~/.assistant/app.sqlite` → `~/.clara/app.sqlite`
- `~/.assistant/tasks/` → `~/.clara/tasks/`
- `~/.assistant/users/<user-id>/` → `~/.clara/users/<user-id>/`
- `~/.assistant/run-logs/` → `~/.clara/run-logs/`

**`docs/architecture-reset.md`**
- All `~/.assistant/` → `~/.clara/`

**`docs/tools.md`**
- All `~/.assistant/` → `~/.clara/`

**`docs/api.md`**
- All `~/.assistant/` → `~/.clara/`

**`docs/run-logging.md`**
- All `~/.assistant/` → `~/.clara/`

**`docs/agents.md`**
- All `~/.assistant/` → `~/.clara/`

### 19. Tests

All test files need the same replacements. Key patterns:

**Path replacements:**
- `~/.assistant/` → `~/.clara/`
- `"assistant_memories"` → `"memories"`
- `"user": "assistant"` → `"user": "clara"`
- `ASSISTANT_*` → `CLARA_*`
- `ASSISTANT_DIR` → `CLARA_DIR`
- `ASSISTANT_DATA_DIR` → `CLARA_DATA_DIR`
- `{"name":"assistant"}` → `{"name":"clara"}`

**Specific test files:**

- `src/lib/server/memory/mem0.test.ts` — `assistant_memories`, `assistant` user, `assistant-test` temp dirs
- `src/lib/server/memory/context.test.ts` — `assistant-test` temp dir
- `src/lib/server/memory/factory.test.ts` — `assistant_memories`, `assistant-test` temp dir
- `src/lib/server/memory/mem0/config.test.ts` — `assistant_memories`
- `src/lib/server/core/identity.test.ts` — test description: `~/.assistant/` → `~/.clara/`
- `src/lib/server/core/users.test.ts` — `ASSISTANT_*` env vars, `~/.assistant/` paths
- `src/lib/server/core/app-root.test.ts` — `ASSISTANT_APP_ROOT`, `{"name":"assistant"}`
- `src/lib/server/core/workspace.test.ts` — `ASSISTANT_DATA_DIR`, `~/.assistant/`
- `src/lib/server/observability/run-logs.test.ts` — `~/.assistant/` paths
- `src/lib/server/tasks/execution-engine.step-timeout.test.ts` — `ASSISTANT_DATA_DIR`
- `src/lib/server/tasks/definitions.test.ts` — `ASSISTANT_DATA_DIR`
- `src/lib/server/tasks/shell.test.ts` — `ASSISTANT_*` env vars, `ASSISTANT_DIR`
- `src/lib/server/integrations/shell.test.ts` — `ASSISTANT_USER_ID`
- `src/lib/server/chat/execution.test.ts` — `assistantMessageId`, `assistantContent`, `assistantIdx` — these are variable names, NOT the role. They're fine as-is.
- `src/lib/server/chat/memory-review.test.ts` — `assistant` role in test data — DO NOT change (role: "assistant")
- `src/lib/server/chat/search.test.ts` — `assistant` role in test data — DO NOT change (role: "assistant")
- `src/lib/server/chat/compaction.test.ts` — `assistant` role in test data — DO NOT change (role: "assistant")
- `src/routes/api/tasks/tasks.test.ts` — `assistantDir` variable, mocked `paths.ts`
- `src/lib/components/__tests__/Chat.history.test.ts` — `assistant` role in test data — DO NOT change
- `src/lib/chat-client.test.ts` — `X-Assistant-Message-Id` header — DO NOT change (this is an HTTP header)
- `src/lib/server/instructions/agents.test.ts` — `{"name":"assistant"}` in package.json mocks, `ASSISTANT_APP_ROOT`
- `src/lib/server/instructions/skills.test.ts` — expects `~/.assistant/skills/` in create-skill content → change to `~/.clara/skills/`
- `src/lib/settings-form.test.ts` — `assistant_memories`
- `src/lib/server/core/settings.test.ts` — `assistant_memories`

### 20. Verify

Run in order:
1. `npm run check` — TypeScript type check
2. `npm test` — unit tests
3. `npm run build` — production build

## Friction points

1. **`role: "assistant"`** — The OpenAI protocol role appears ~40+ times. Must NOT be replaced. Only replace env var names, path strings, service names, DB names, and UI text.
2. **`X-Assistant-Message-Id` HTTP header** — Part of the API contract. Must NOT change.
3. **`assistantBaseUrl` config field** — Part of the Telegram config schema. Must NOT change (breaking for existing configs). Only display text changes.
4. **`assistantMessageId`, `assistantContent`, `assistantIdx` variable names** — These are internal variable names, not the role. They're fine as-is.
5. **Test mocks** — Tests that mock `paths.ts` import the constant name. When renamed, all mock setups need the new name.
6. **`package.json` in tests** — Some tests write `{"name":"assistant"}` to temp package.json. Change to `{"name":"clara"}`.
7. **`data/tasks/soul-update.md`** — Large file (~342 lines) with many prose references to "assistant". Each needs to be changed to "Clara" carefully.
8. **Chat compaction/search display** — Changing `"Assistant:"` to `"Clara:"` in formatted conversation lines changes the prompt format. This is intentional (Clara is the assistant's name) but could affect model parsing of context.
