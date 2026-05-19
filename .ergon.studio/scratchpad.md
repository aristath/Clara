# Conventions

- Project is named "Clara" — the assistant's name and the product name
- Do not rename `role: "assistant"` in chat messages — that's the OpenAI protocol role
- `X-Assistant-Message-Id` HTTP header is part of the API contract — must not change
- `assistantBaseUrl` is a Telegram config field name — must not change (breaking for existing configs)
- Core files are read-only; all user writes go to `~/.clara/`
- Breaking changes (env vars, paths, db names) need migration strategy before implementation

# Notes

- Rename from "assistant" → "Clara" is complete across the codebase ✅
- Avatar kiosk is a separate sub-app at `apps/avatar-kiosk/` with its own systemd service
- Task system has gone through significant iteration — execution engine, tools, definitions, markdown parsing, validation

# Decisions

- Chose to investigate before acting — user explicitly said "do not take action yet"
- Distinguished between: (a) Clara as the assistant's identity (already in code), (b) "assistant" as the product/project name (needed renaming), (c) `role: "assistant"` as OpenAI protocol (must NOT change)
