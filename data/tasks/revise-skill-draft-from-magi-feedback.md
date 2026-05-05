---
name: "Revise Skill Draft From MAGI Feedback"
type: "prompt"
timeout: 0
description: "Apply MAGI feedback to produce a revised SKILL.md draft."
---
Revise the skill draft based on MAGI's feedback.

Current draft:
{{current-draft.output}}

MAGI's feedback:
{{magi-review.output}}

Apply the feedback precisely. Output ONLY the complete revised SKILL.md content (frontmatter + body), nothing else.