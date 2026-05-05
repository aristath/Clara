---
name: "Review Skill Draft With MAGI"
type: "magi"
timeout: 0
description: "Ask MAGI to critique whether a skill draft solves the identified pattern."
---
Review this skill draft critically.

Skill draft:
{{current-draft.output}}

The problem this skill is meant to solve:
{{assess.output}}

Assess:
- Does the description clearly signal when to invoke this skill? Is it specific enough?
- Is the body concise? Does it include only what the LLM doesn't already know?
- Are the instructions actionable and specific?
- Would this skill reliably address the problem described in the brief above?