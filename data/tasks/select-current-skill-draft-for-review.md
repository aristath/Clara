---
name: "Select Current Skill Draft For Review"
type: "prompt"
timeout: 0
description: "Output the latest available skill draft for review or refinement."
---
Output the current skill draft verbatim. If a revised version exists below, prefer it; otherwise output the initial design.

Initial design:
{{design-skill.output}}

Most recent revision (may be empty on first iteration):
{{revise-skill.output}}

Output ONLY the SKILL.md content, nothing else.