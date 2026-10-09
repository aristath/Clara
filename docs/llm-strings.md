# LLM Strings

Code-owned text shown to the model lives in `data/llm-strings.json`.

That file is the editable source for:

- chat and tool-loop system prompt fragments
- autonomy prompt fragments
- memory context headings and labels
- built-in and contextual tool descriptions
- the default MCP tool description, plus optional per-server/per-tool MCP overrides
- discovery tool prose and core capability-group descriptions
- generic tool-result wrappers

Agents and skills are already editable Markdown under `data/agents/` and `data/skills/`.

Discovery child metadata resolves descriptions in this order: a Clara-owned
`mcp_tools.<server>.<tool>.description` override, a whitespace-normalized and
500-character-bounded MCP description, then `mcp_tools.default.description`.
The compact JSON result includes `descriptionSource` (`clara`, `mcp`, or
`fallback`) so server-provided metadata is explicit rather than silently
treated as Clara-authored instructions.

Native revealed MCP definitions use Clara-owned descriptions. Add
`mcp_tools.<server>.<tool>.parameters.<name>.description` to expose an editable
parameter description. External MCP schema descriptions are otherwise stripped
before a definition is shown to the model.

When adding new model-facing text in TypeScript, add a stable key to `data/llm-strings.json` and read it with `llmString()` or `maybeLlmString()` from `src/lib/server/llm/strings.ts`.

Tool execution adds a runtime policy suffix and the reserved `_execution` schema
through [execution-policy.ts](../src/lib/server/tools/execution-policy.ts).
Those generated controls are distinct from the base editable descriptions and
are documented in [tool jobs](tool-jobs.md). Adding a built-in description key
updates the generated [tool inventory](tool-catalog.md) checks.
