# Conventions

- Project is being renamed from "assistant" to "Clara" — Clara's own name
- Do not rename `role: "assistant"` in chat messages — that's the OpenAI protocol role
- Breaking changes (env vars, paths, db names) need migration strategy before implementation

# Notes

- Clara is already deeply embedded in the codebase as the assistant's identity — autonomy service, docs, tool descriptions, tests, assets all use "Clara"
- The "assistant" name exists at multiple layers: project name, data directory, env vars, systemd service, UI brand, database names
- `~/.assistant/` → `~/.clara/` renamed in all source code, hardware, systemd, docs ✅
- `ASSISTANT_*` env vars → `CLARA_*` renamed in all source code, hardware, clients, systemd ✅

# Decisions

- Chose to investigate before acting — user explicitly said "do not take action yet"
- Distinguished between: (a) Clara as the assistant's identity (already in code), (b) "assistant" as the product/project name (needs renaming), (c) `role: "assistant"` as OpenAI protocol (must NOT change)
