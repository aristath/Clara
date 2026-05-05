# Agents

Agents are Markdown files with YAML frontmatter that define a system prompt, temperature, and associated skills. Selecting an agent changes the system prompt and capabilities available to the LLM.

## Agent File Format

Agents live in `data/agents/<id>.md` (core) or `~/.assistant/agents/<id>.md` (overlay).

```yaml
---
name: Researcher
description: Specialized in research and analysis
temperature: 0.7
skills:
  - graphify
  - summarizer
---

You are a research assistant. You excel at:
- Gathering information from multiple sources
- Analyzing data and identifying patterns
- Producing well-structured reports
```

### Frontmatter Fields

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | No | Display name (defaults to filename without extension) |
| `description` | string | No | Brief description of the agent's purpose |
| `temperature` | number | No | LLM temperature for this agent (0-2) |
| `skills` | string[] | No | List of skill names to load and inject into the system prompt |

### Body

The body of the file becomes the agent's system prompt. It's sent to the LLM as the `system` message, prefixed with the current date/time.

## Resolved Agent

When an agent is resolved (via `resolveAgent()`), the following happens:

1. The agent file is loaded (overlay first, then core)
2. Frontmatter is parsed for metadata
3. Each listed skill is loaded and its content is appended to the system prompt
4. The result is a `ResolvedAgent` with a complete system prompt

```typescript
interface AgentConfig {
  id: string
  name: string
  description: string
  temperature?: number
  skills: string[]
}

interface ResolvedAgent extends AgentConfig {
  systemPrompt: string   // body + skill blocks
}
```

### System Prompt Assembly

The resolved system prompt is constructed as:

```
<body content>

## Skill: <skill1-name>

<skill1-content>

## Skill: <skill2-name>

<skill2-content>
```

Each skill is appended as a section with its name as a heading.

## Agent Resolution Order

1. **Overlay first:** Check `~/.assistant/agents/<id>.md`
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
Today's date and time is 2026-04-30T12:00:00.000Z.

<agent system prompt>
```

The agent's temperature is used for the LLM call.

### In Pipelines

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
