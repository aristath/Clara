---
name: create-skill
description: Create or update a reusable skill: a compact, self-contained instruction set that teaches the assistant a repeatable domain process, tool sequence, or local convention. Use when the user wants a capability the assistant should remember and invoke on future requests.
---

# Skill Creator

Skills are reusable instruction sets loaded on demand with `use_skill`. They should teach a repeatable procedure, not restate general knowledge.

## Core principles

### Concise is key

The context window is shared. Every token in a skill competes with conversation history, tools, and the actual request. Assume the model already knows general best practices; only include local procedures, brittle details, exact commands, or decision rules that materially change execution. Prefer one concrete example over three explanatory sentences.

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
~/.assistant/skills/<skill-name>/SKILL.md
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

1. Infer reasonable defaults from context. Ask only when a missing answer would change the skill's contract.
2. Draft the description first. If it cannot be described in two sentences, split the scope.
3. Write the body with the minimum instructions needed to execute the task reliably.
4. Create the file:

```
run_shell command="mkdir -p ~/.assistant/skills/<skill-name>"
write_file path="~/.assistant/skills/<skill-name>/SKILL.md" content="..."
```

5. Confirm the skill name, its description, and where it was written.

## What makes a bad skill

- Restating things the LLM already knows (general coding practices, obvious tool usage)
- Vague descriptions that don't clearly signal when to invoke the skill
- A single skill covering multiple unrelated tasks — split it
- Verbosity in the body that adds no procedural value
