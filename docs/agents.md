# Agents

Agents are Markdown system instructions with frontmatter. They select a prompt,
optional temperature, and skills. They do not create a separate permission sandbox.
[agents.ts](../src/lib/server/instructions/agents.ts) owns resolution.

## Format and resolution

Core files live in `data/agents/<id>.md`; shared overrides live in
`~/.clara/agents/<id>.md`. The overlay completely replaces the same core ID.
Missing IDs resolve to null; unavailable selected chat agents produce an error.

```markdown
---
name: Example agent
description: Focused investigation
temperature: 0.3
skills:
  - example-skill
---

Read the supplied evidence and explain your conclusion.
```

Supported fields are `name`, `description`, `temperature`, and `skills`. Name and
description must be strings. The body is the system prompt; enabled selected
skills are appended as instruction blocks. Built-in MAGI agents are in
[data/agents](../data/agents).

## Chat and focused calls

Pass `agentId` to a chat request or choose an agent in the client. Context assembly
combines current identity/date/workspace/runtime policy with the resolved agent.
Optional `skillId` selects a skill for a chat independently of agent selection.

When `ToolContext.agentRunner` exists, `spawn_agent` accepts required `prompt`
plus optional `agent` and `system_prompt`. The worker uses the normal persistent
chat runner with an independent context, current Clara identity, inherited user
scope, workspace, and tool permissions. All caller capabilities are available
through the same discovery interface: built-ins, skills, MCP, background jobs,
nested agents, and loops. `system_prompt` adds instructions to this normal context.
Workers are retained for recovery and inspection but omitted from chat lists,
phone sync, and chat-completion notifications. Their microphone and automatic
speech playback preferences are disabled.

`spawn_agent` waits by default; `_execution.mode: "async"` returns an accepted
job ID. The result becomes terminal after the worker and its child jobs settle.
Successful background completion does not trigger a parent model turn. See
[tool jobs](tool-jobs.md) for cancellation, recovery, and loop contracts.
The [contextual implementation](../src/lib/server/tools/contextual.ts) also exposes
`propose_identity_edit`, which obtains a MAGI verdict before saving an identity version.

Agent execution is implemented by [the LLM agent modules](../src/lib/server/llm/agent)
and the [tool-loop adapter](../src/lib/server/llm/tool-loop.ts). Durable autonomy
uses the normal persistent chat path; automation `ask_clara` generates bounded
reasoning without tools. The restored [playbook pipeline](playbooks.md) supports the
original inline MAGI steps and folder `magi()` helper through this tool-loop
adapter.

`GET /api/agents` lists available agent definitions. The repo has no agent
CRUD HTTP endpoints; shared custom agents are files. See [skills](skills.md),
[identity](identity.md), and [tools](tools.md).
