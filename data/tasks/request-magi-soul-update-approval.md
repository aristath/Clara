---
name: "Request MAGI SOUL Update Approval"
type: "magi"
timeout: 0
description: "Ask MAGI whether a proposed SOUL.md change brief is justified by the evidence."
---
A user's reaction patterns have been analyzed and the following change brief has been written for the AI assistant's SOUL.md identity file.

Reaction summaries:
{{summarize.output}}

Proposed change brief:
{{judge.output}}

Current SOUL.md (for reference):
{{read-soul.output}}

Do you agree that this change is warranted? Consider:
- Is the evidence from the reaction patterns genuinely strong enough to justify modifying the assistant's core identity?
- Is the brief specific and well-reasoned, or is it vague or overfitted to a few interactions?
- Would implementing this brief meaningfully improve the assistant's alignment with the user's preferences without compromising its coherence or integrity?