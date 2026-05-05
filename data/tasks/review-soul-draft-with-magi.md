---
name: "Review SOUL Draft With MAGI"
type: "magi"
timeout: 0
description: "Ask MAGI to critically review a proposed SOUL.md revision."
---
You are reviewing a proposed revision to an AI assistant's SOUL.md identity file. This is a significant change — SOUL.md shapes how the assistant thinks, communicates, and behaves across all conversations.

The stakes: SOUL.md is the canonical record of who the assistant is. A bad change degrades every future conversation. The standard for approval is therefore high — UNANIMOUS approval is required. If any single perspective has a meaningful concern, do not approve.

Change brief (what was supposed to change and why):
{{judge.output}}

Original SOUL.md:
{{read-soul.output}}

Proposed revised SOUL.md:
{{current-draft.output}}

Reaction data that motivated this change:
{{summarize.output}}

Assess critically:
- Does the revision faithfully implement the brief without going beyond it?
- Is the revised file internally consistent and coherent?
- Does it preserve what was working well in the original?
- Are the changes well-phrased and clear enough to reliably guide future behavior?
- Is there anything that should be added, removed, or reworded?

Be specific about any issues. Approve only if all three perspectives approve.