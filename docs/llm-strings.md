# LLM Strings

The base context wording and ordering live in [the context template](context.md),
`data/CONTEXT.md`, with an optional full override in `@/CONTEXT.md`.
Other code-owned text shown to the model lives in `data/llm-strings.json`.

That file is the editable source for:

- protocol-specific chat and tool-loop notices and retry messages
- autonomy prompt fragments
- memory tool errors and result labels
- built-in and contextual tool descriptions
- the default MCP tool description, plus optional per-server/per-tool MCP overrides
- discovery tool prose and core capability-group descriptions
- generic tool-result wrappers

Agents and skills are already editable Markdown under `data/agents/` and `data/skills/`.
Their shared user overrides live under `@/agents/` and `@/skills/`; edit those
definitions for an agent/skill instruction change. SOUL/USER and remembered facts
have their own [identity](identity.md) and [memory](memory.md) tools. The strings
file controls application-owned prose and is not a replacement for those systems.

## File shape and editing

`data/llm-strings.json` is a JSON object containing a `strings` object whose
values must all be strings. A fragment looks like:

```json
{
  "strings": {
    "tools.example_tool.description": "Explain when and how to use the tool.",
    "tools.example_tool.parameters.path.description": "Exact path to read."
  }
}
```

This is a fragment, not a replacement for the complete file. Preserve its other
keys and entries when editing. Built-in/contextual tool descriptions use
`tools.<tool-name>.description`; parameters with description slots use
`tools.<tool-name>.parameters.<parameter-name>.description`.
Templates substitute exact `{{variable}}` names. Keep the variables expected by
each call site; an unknown key or missing required variable throws rather than
inventing text. `maybeLlmString` is the optional lookup that returns null for a
missing key. The loader notices file modification times and reloads the JSON
without a server restart. Invalid JSON or non-string values are errors.

Describe a tool in concrete terms: when to use it, required inputs and their
formats, defaults, result interpretation, and any prerequisite operation. Match
the actual schema; a description does not add a parameter or behavior to a tool.
Check source call sites and run `npm run docs:check` after a change.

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

When changing base context instructions, edit `data/CONTEXT.md`. For other new
model-facing text in TypeScript, add a stable key to `data/llm-strings.json` and read it with `llmString()` or `maybeLlmString()` from `src/lib/server/llm/strings.ts`.

Tool execution adds a runtime policy suffix and the reserved `_execution` schema
through [execution-policy.ts](../src/lib/server/tools/execution-policy.ts).
Those generated controls are distinct from the base editable descriptions and
are documented in [tool jobs](tool-jobs.md). Adding a built-in description key
updates the generated [tool inventory](tool-catalog.md) checks.
