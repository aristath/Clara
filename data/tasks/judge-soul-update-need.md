---
name: "Judge SOUL Update Need"
type: "prompt"
timeout: 0
description: "Decide whether reaction patterns warrant a conservative change to SOUL.md."
---
You have summarized patterns from user reactions to an AI assistant. Now you must determine whether those patterns indicate that the assistant's identity file (SOUL.md) needs updating.

Reaction summaries:
{{summarize.output}}

Current SOUL.md:
{{read-soul.output}}

Your task: compare the reaction patterns against the current SOUL.md. Determine whether the SOUL.md already captures the user's preferences, or whether there are meaningful gaps or contradictions.

Be conservative. A SOUL.md update is warranted only if the patterns are clear, consistent, and not already reflected in the current file. Minor preferences, one-off signals, or things already implied by existing guidance do not warrant a change.

If a change IS warranted, start your response with CHANGE_WARRANTED: and write a specific brief — what should change, what section it belongs in, and why the reaction data supports it. Be concrete, not vague.

If no change is warranted, start your response with NO_CHANGE_WARRANTED: and give a one-sentence reason.