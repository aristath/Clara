# Skills

Skills are Markdown files that provide specialized instructions to the LLM. They're loaded on-demand via the `use_skill` tool, which injects the skill's content into the conversation.

## Skill Directory Structure

Skills live in directories under `data/skills/<name>/SKILL.md` (core) or `~/.assistant/skills/<name>/SKILL.md` (overlay).

```
data/skills/
├── graphify/
│   └── SKILL.md
├── summarizer/
│   └── SKILL.md
└── <skill-name>/
    └── SKILL.md
```

## SKILL.md Format

Each skill file uses YAML frontmatter followed by the skill content:

```yaml
---
name: Graphify
description: Convert any input into a knowledge graph with clustered communities
---

# graphify

## Skill: graphify

Your task is to analyze the provided input and produce a knowledge graph.

Steps:
1. Read the input (code, docs, papers, or images)
2. Extract entities and relationships
3. Cluster entities into communities
4. Produce an HTML visualization and JSON export
```

### Frontmatter Fields

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | No | Display name (defaults to directory name) |
| `description` | string | No | Brief description shown in the `use_skill` tool's available skills list |

### Body

The body is the skill's instruction set — the content that gets injected into the LLM's context when the skill is loaded.

## Loading Skills

### `loadSkill(skillName: string)`

Loads a single skill by name:

1. Check overlay: `~/.assistant/skills/<name>/SKILL.md`
2. Fall back to core: `data/skills/<name>/SKILL.md`
3. Parse frontmatter and return `{ name, description, content }`
4. Return `null` if not found

Overlay skills completely replace core skills with the same name.

### `listSkills()`

Lists all available skills:

1. Collects all `SKILL.md` files from core and overlay skill directories (using the file-list merge system)
2. Parses each file and returns an array of `Skill` objects

## Using Skills

### Via `use_skill` Tool

The LLM can call `use_skill` to load a skill:

```json
{
  "name": "graphify"
}
```

The tool returns the skill's content formatted as:

```
# Skill: graphify

<skill content>
```

The LLM then follows the skill's instructions in its next response.

### Available Skills List

When skills are loaded in the context, the `use_skill` tool's description includes a listing of all available skills:

```
Load a skill to gain specialised capabilities for the current task. Call this when a user's request matches a skill's purpose — the skill's instructions will be returned for you to follow.

Available skills:
- graphify: Convert any input into a knowledge graph with clustered communities
- summarizer: Summarize long documents and conversations
```

This list is dynamically generated from the loaded skills each time the LLM is called.

## Skill Interface

```typescript
interface Skill {
  name: string
  description: string
  content: string
}
```

## Skills in Agents

Agents can declare skills in their frontmatter. When an agent is resolved, its skills are automatically loaded and appended to the system prompt. This gives the agent persistent access to those skills without needing to call `use_skill`.

```yaml
---
name: Researcher
skills:
  - graphify
  - summarizer
---

You are a research assistant...
```

The resolved system prompt would include:

```
You are a research assistant...

## Skill: graphify

<graphify content>

## Skill: summarizer

<summarizer content>
```

## Skills in Workflows

Skills are not automatically available in workflow steps. They must be explicitly included in the `ToolContext` to make `use_skill` available. By default, workflow steps do not have skills loaded — only `agentRunner` and `workflowRunner` are provided.

## Overlay Support

Skills follow the overlay system:
- Overlay skills at `~/.assistant/skills/<name>/SKILL.md` replace core skills
- New skills can be added only in the overlay
- Core skills that aren't overridden remain available
