# LLM Strings

Code-owned text shown to the model lives in `data/llm-strings.json`.

That file is the editable source for:

- chat and tool-loop system prompt fragments
- autonomy prompt fragments
- memory context headings and labels
- task condition prompts
- built-in and contextual tool descriptions
- the default MCP tool description, plus optional per-server/per-tool MCP overrides
- generic tool-result wrappers

Agents, skills, and task prompts are already editable Markdown under `data/agents/`, `data/skills/`, and `data/tasks/`.

MCP tool descriptions use `mcp_tools.default.description` unless a more specific
key exists. Add `mcp_tools.<server>.<tool>.description` to override one MCP tool,
or `mcp_tools.<server>.<tool>.parameters.<name>.description` to expose an
editable parameter description. External MCP schema descriptions are otherwise
stripped before the tool list is shown to the model.

When adding new model-facing text in TypeScript, add a stable key to `data/llm-strings.json` and read it with `llmString()` or `maybeLlmString()` from `src/lib/server/llm/strings.ts`.
