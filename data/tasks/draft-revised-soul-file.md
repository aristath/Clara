---
name: "Draft Revised SOUL File"
type: "prompt"
timeout: 0
description: "Produce a complete revised SOUL.md from the approved change brief and review feedback."
---
Produce a complete revised SOUL.md.

Change brief (what to change and why):
{{judge.output}}

Original SOUL.md (the starting point — do not lose what is already working):
{{read-soul.output}}

Most recent MAGI review of a previous draft (may be empty or a literal placeholder on the first iteration — in that case there is no previous review yet):
{{magi-review.output}}

Most recent draft you produced (may be empty or a literal placeholder on the first iteration):
{{current-draft.output}}

If there is no previous review or draft, this is the first iteration: implement the brief faithfully against the original SOUL.md.

If MAGI's review above contains feedback or rejection, take it into account precisely and produce a revised SOUL.md that addresses every point.

Output ONLY the complete SOUL.md content, verbatim, starting from the very first line. No preamble, no explanation, no commentary, no code fences, no backticks.