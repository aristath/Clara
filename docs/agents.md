# Agents

Agents are Markdown system instructions with frontmatter. They select a prompt,
optional temperature, and skills. They do not create a separate permission sandbox.
The [Go instructions package](../packages/instructions) owns discovery and resolution.
[agents.ts](../src/lib/server/instructions/agents.ts) retains the Core interface and
renders selected skill blocks with the application's configured prompt templates.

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
overlay flag. File writes and shell commands require Advanced Tools and
permission; reading files and listing directories require only tool permission.
Wait for filesystem write jobs to finish before using a new definition.
New files may take up to five seconds to appear in cached metadata lists.

## Chat and focused calls

Pass `agentId` to a chat request or choose an agent in the client. Context assembly
combines current identity/date/workspace/runtime policy with the resolved agent.
Optional `skillId` selects a skill for a chat independently of agent selection.

`spawn_agent` accepts a required `prompt`, optional named `agent`, and optional
`reasoning_effort`. It sends only the named agent's Markdown body as a system
message and the literal prompt as a user message. With no named agent, only the
user message is sent. It does not load SOUL, USER, CONTEXT templates, skills,
memories, tool definitions, or a parent transcript. Each request
uses the model's reported full context window. Inputs and results are retained
by the durable tool-job ledger; these workers do not create chat sessions.

`spawn_clara_agent` provides the full Clara worker: an independent persistent chat,
current identity and runtime context, inherited user scope, workspace and tool
permissions, capability discovery, MCP tools, nested agents and loops. It also
accepts `system_prompt` as additional instructions. The parent's transcript is
not copied automatically. Worker sessions remain hidden from ordinary chat lists,
phone sync and completion notifications, with microphone and automatic speech
playback disabled. The call waits for its worker and child jobs to settle.

`consult_magi` sends the identical complete proposal to `magi-melchior`,
`magi-balthasar` and `magi-caspar` through three sequential `spawn_agent` jobs.
Their complete responses are sent to a fourth isolated call using `magi` as the
aggregator. Each request has its own context. Completed reviews survive restart
and are reused. Missing or unreadable votes leave the review incomplete; the
aggregator's consensus and tally must agree with the saved votes.

See [tool jobs](tool-jobs.md) for cancellation, recovery, and loop contracts.
The [contextual implementation](../packages/core/domains/tool_registry.go) also exposes
`propose_identity_edit`, which obtains a MAGI verdict before saving an identity version.

Playbook prompt steps use a separate tool-loop context. Their inline agent
callback does not load the chat transcript or SOUL/USER; provide all required
context explicitly. In that focused callback, a named agent supplies its system
instructions and temperature in preference to `system_prompt`. The durable
`toolResult(..., { durable: true })` job path uses the normal worker backend.

Agent execution uses [native workflows](../packages/core/domains/job_workflow.go)
and the [native selected-model loop](../packages/core/domains/playbook_model.go). Durable autonomy
uses the normal persistent chat path; automation `ask_clara` generates bounded
reasoning without tools. The [playbook pipeline](playbooks.md) supports
inline MAGI steps and the folder `magi()` helper through the same durable
`consult_magi` pipeline used by identity reviews.

`GET /api/agents` lists available agent definitions. The repo has no agent
CRUD HTTP endpoints; shared custom agents are files. See [skills](skills.md),
[identity](identity.md), and [tools](tools.md).
