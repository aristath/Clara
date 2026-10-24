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
description, when supplied, must be strings; omission defaults to the filename
ID and an empty description. `temperature` is a number. `skills` is an indented
list of skill **folder IDs**, as shown above, not an inline JSON array. Agent
and skill frontmatter use their own simple parser, not the playbook format.
The body is the system prompt; enabled selected
skills are appended as instruction blocks. Built-in MAGI agents are in
[data/agents](../data/agents).

To create an agent, create `@/agents/` if necessary with `run_shell`, then use
`write_file` to save `@/agents/<id>.md` in the format above. To modify a core
agent, copy its complete Markdown file into that same override path, retaining
its filename ID, then edit the copy. Inspect an existing override before writing.
Removing an override restores the core definition; there is no disabled-agent
overlay flag. These filesystem tools require Advanced Tools and permission.
Wait for filesystem write jobs to finish before using a new definition.
New files may take up to five seconds to appear in cached metadata lists.

## Chat and focused calls

Pass `agentId` to a chat request or choose an agent in the client. Context assembly
combines current identity/date/workspace/runtime policy with the resolved agent.
Optional `skillId` selects a skill for a chat independently of agent selection.

In normal chat, `spawn_agent` accepts required `prompt` plus optional `agent`
(the filename ID), `system_prompt`, and `reasoning_effort` (a configured reasoning
label). `system_prompt` adds instructions and does not replace the SOUL or
the named agent. Give the worker a self-contained task and the evidence it needs;
it does not inherit the parent conversation's transcript automatically.

```json
{
  "prompt": "Review the supplied draft for contradictions: ...",
  "agent": "magi",
  "reasoning_effort": "low"
}
```

The normal chat worker uses the persistent
chat runner with an independent context, current Clara identity, inherited user
scope, workspace, and tool permissions. All caller capabilities are available
through the same discovery interface: built-ins, skills, MCP, background jobs,
nested agents, and loops. `system_prompt` adds instructions to this normal context.
Workers are retained for recovery and inspection but omitted from chat lists,
phone sync, and chat-completion notifications. Their microphone and automatic
speech playback preferences are disabled.

Native `spawn_agent` calls wait; explicit internal workflow scheduling can return an accepted
job ID. The result becomes terminal after the worker and its child jobs settle.
Successful background completion does not trigger a parent model turn. See
[tool jobs](tool-jobs.md) for cancellation, recovery, and loop contracts.
The [contextual implementation](../src/lib/server/tools/contextual.ts) also exposes
`propose_identity_edit`, which obtains a MAGI verdict before saving an identity version.

Playbook prompt/MAGI steps use a separate tool-loop context. Their inline agent
callback does not load the chat transcript or SOUL/USER; provide all required
context explicitly. In that focused callback, a named agent supplies its system
instructions and temperature in preference to `system_prompt`. The durable
`toolResult(..., { durable: true })` job path uses the normal worker backend.

Agent execution uses [worker workflows](../src/lib/server/tools/workflows/runtime.ts)
and the [tool-loop adapter](../src/lib/server/llm/tool-loop.ts). Durable autonomy
uses the normal persistent chat path; automation `ask_clara` generates bounded
reasoning without tools. The [playbook pipeline](playbooks.md) supports
inline MAGI steps and the folder `magi()` helper through this tool-loop
adapter.

`GET /api/agents` lists available agent definitions. The repo has no agent
CRUD HTTP endpoints; shared custom agents are files. See [skills](skills.md),
[identity](identity.md), and [tools](tools.md).
