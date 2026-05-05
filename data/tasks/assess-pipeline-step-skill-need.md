---
name: "Assess Pipeline Step Skill Need"
type: "prompt"
timeout: 0
description: "Decide whether a recurring step failure pattern justifies a new skill."
---
Based on this reflection of step "{{step_label.output}}" (id: {{step_id.output}}):

{{analyze.output}}

Determine whether a new skill would meaningfully improve future runs of THIS kind of step. A skill is worth creating if there is a clear pattern — something the LLM systematically struggles with on this step (or steps like it) that a targeted instruction set would reliably fix. A skill is NOT needed for one-off errors, network failures, or missing data.

If a skill would help: output a brief describing exactly what the skill should cover — the problem pattern, the target behavior, and what instructions would fix it. Start your response with "SKILL NEEDED:".

If no skill is needed: output "NO SKILL NEEDED" followed by a one-sentence reason.