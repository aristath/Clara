# Agents

Agents are Markdown files with YAML frontmatter that define a system prompt, temperature, and associated skills. Selecting an agent changes the system prompt and capabilities available to the LLM.

## Agent File Format

Agents live in `data/agents/<id>.md` (core) or `~/.clara/agents/<id>.md` (overlay).

1. **Overlay first:** Check `~/.clara/agents/<id>.md`
2. **Core fallback:** If not in overlay, check `data/agents/<id>.md`
3. **Not found:** Return `null`

This means overlay agents completely replace core agents with the same ID.

## Using Agents

### In Chat

Agents are selected by passing `agentId` in the chat request:

```json
POST /api/chat
{
  "messages": [...],
  "agentId": "researcher"
}
```

The agent's system prompt is prepended to the date prefix:

```
Today's date and time is 2026-04-30 15:00:00.

<agent system prompt>
```

The agent's temperature is used for the LLM call.

### In Tasks

Agents can be used via the `spawn_agent` tool, invoked by the LLM within a prompt or MAGI task:

```json
{
  "id": "delegate-research",
  "name": "Delegate Research",
  "type": "prompt",
  "timeout": 600,
  "config": {
    "prompt": "Use spawn_agent to research the latest developments in quantum computing. Use the 'researcher' agent for this task."
  }
}
```

The `spawn_agent` tool accepts an `agent` parameter to specify which agent to use (provides its system prompt and temperature), or a `system_prompt` parameter for a custom prompt.

## Agent List

Agents are listed via `GET /api/agents`, which calls `listAgents()`:

1. Collects all `.md` files from core and overlay agent directories
2. Parses frontmatter for each file
3. Returns an array of `AgentConfig` objects (unresolved — no system prompt)

## Known Agent: "magi"

The `magi` agent is used by MAGI tasks. If it does not exist, that task fails with an error. This agent should be created in `data/agents/magi.md` or the active user's agent overlay.
