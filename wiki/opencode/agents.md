# Agents

Agents are specialized AI assistants with custom prompts, models, and tool access. OpenCode has two types: **primary agents** (directly interacted with) and **subagents** (invoked by primary agents or via `@` mention).

## Built-in Agents

### Primary Agents

| Agent | Mode | Description |
|-------|------|-------------|
| **Build** | `primary` | Default agent with all tools enabled |
| **Plan** | `primary` | Restricted agent — all file edits and bash set to `ask` |
| **Compaction** | `primary` | Hidden system agent for context compaction |
| **Title** | `primary` | Hidden system agent for session titles |
| **Summary** | `primary` | Hidden system agent for session summaries |

### Subagents

| Agent | Mode | Description |
|-------|------|-------------|
| **General** | `subagent` | Full tool access (except todo), multi-step tasks |
| **Explore** | `subagent` | Read-only, fast codebase exploration |

## Usage

- **Primary agents**: Tab key to cycle, or `ctrl+x a` to list
- **Subagents**: `@mention` in messages, or auto-invoked by primary agents
- **Navigation**: `ctrl+x down` → first child, `right` → next child, `left` → prev child, `up` → parent

## Configuration

### JSON

```json
{
  "agent": {
    "code-reviewer": {
      "description": "Reviews code for best practices",
      "mode": "subagent",
      "model": "anthropic/claude-sonnet-4-5",
      "temperature": 0.1,
      "steps": 5,
      "prompt": "{file:./prompts/code-review.txt}",
      "permission": { "edit": "deny", "bash": { "*": "ask", "git status *": "allow" } },
      "hidden": false,
      "color": "accent",
      "top_p": 0.9
    }
  }
}
```

### Markdown

Place in `~/.config/opencode/agents/` or `.opencode/agents/`:

```markdown
---
description: Reviews code for quality and best practices
mode: subagent
model: anthropic/claude-sonnet-4-5
temperature: 0.1
permission:
  edit: deny
  bash:
    "*": ask
    "git diff": allow
---

You are in code review mode. Focus on:
- Code quality and best practices
- Potential bugs and edge cases
```

## Options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `description` | string | Yes | What the agent does and when to use it |
| `mode` | string | No | `primary`, `subagent`, or `all` (default: `all`) |
| `model` | string | No | Model ID (`provider/model-id`). Subagents inherit primary agent's model if not set |
| `temperature` | number | No | 0.0–1.0. Defaults to model-specific (typically 0, 0.55 for Qwen) |
| `steps` | number | No | Max agentic iterations before forced text response. Legacy `maxSteps` is deprecated |
| `prompt` | string | No | Path to system prompt file (`{file:...}` syntax) |
| `permission` | object | No | Per-tool allow/ask/deny rules (see [permissions](/wiki/opencode/permissions)) |
| `tools` | object | No | **Deprecated**. Use `permission` instead. `true` = allow all, `false` = deny all |
| `hidden` | boolean | No | Hide from `@` autocomplete (subagents only) |
| `color` | string | No | Hex color or theme color (`primary`, `secondary`, `accent`, `success`, `warning`, `error`, `info`) |
| `top_p` | number | No | Alternative to temperature for randomness control (0.0–1.0) |
| `disable` | boolean | No | Set to `true` to disable the agent |
| `permission.task` | object | No | Control which subagents this agent can invoke via Task tool. Uses glob patterns, last matching rule wins |

### Additional Options

Any other keys are passed through directly to the provider as model options. For example, OpenAI reasoning models:

```json
{
  "agent": {
    "deep-thinker": {
      "reasoningEffort": "high",
      "textVerbosity": "low"
    }
  }
}
```

## Creating Agents

```bash
opencode agent create
```

Interactive wizard: selects global or project location, description, system prompt, and tool access.
