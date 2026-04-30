---
name: create-skill
description: Create or update a skill — a modular, self-contained instruction set that extends the LLM's capabilities for a specific domain or task. Use this when the user wants to teach the assistant a new repeatable capability.
---

# Skill Creator

Skills are reusable instruction sets loaded on demand via `use_skill`. They turn a general-purpose assistant into a specialist for a specific task.

## Core principles

### Concise is key

The context window is shared. Every token in a skill competes with conversation history, other tools, and the actual request. Default assumption: **the LLM is already very smart** — only add what it doesn't already know. Challenge every paragraph: does this justify its token cost? Prefer one concrete example over three explanatory sentences.

### Match specificity to fragility

- **High freedom** (prose instructions): multiple valid approaches, context-dependent decisions
- **Medium freedom** (pseudocode or structured steps): preferred pattern, some variation acceptable
- **Low freedom** (exact commands, specific sequences): fragile operations, must be consistent

### Progressive disclosure

The `description` field is always in context — it's what the LLM uses to decide whether to invoke the skill. The body is only loaded after invocation. So:
- **Description**: comprehensive, specific, action-oriented — describes *what the skill enables* and *when to use it*
- **Body**: the actual instructions — lean, no repetition of what the description already said

## Skill anatomy

```
/home/aristath/assistant/data/skills/<skill-name>/SKILL.md
```

**Frontmatter:**
```yaml
---
name: display-name
description: One or two sentences — what capability this enables and when to invoke it
---
```

**Body:** Instructions the LLM follows after loading the skill. Keep under 300 lines. Include:
- When this skill applies (if not already clear from the description)
- Step-by-step procedure, ordered
- Concrete examples (commands, paths, data shapes)
- Common failure modes and how to handle them

## Creating a skill

1. Clarify with the user: what should the skill do, what inputs/outputs, how often will it be used
2. Draft the description first — if you can't describe it in two sentences, the scope is too broad
3. Write the body with the minimum needed to reliably execute the task
4. Create the file:

```
run_shell command="mkdir -p /home/aristath/assistant/data/skills/<skill-name>"
write_file path="/home/aristath/assistant/data/skills/<skill-name>/SKILL.md" content="..."
```

5. Confirm: tell the user the skill name, its description, and that it will be available on the next request.

## What makes a bad skill

- Restating things the LLM already knows (general coding practices, obvious tool usage)
- Vague descriptions that don't clearly signal when to invoke the skill
- A single skill covering multiple unrelated tasks — split it
- Verbosity in the body that adds no procedural value
