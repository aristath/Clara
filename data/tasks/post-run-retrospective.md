---
name: "Post-Run Retrospective"
enabled: false
schedule: null
description: "Analyze task step logs and create a skill only when repeated behavior justifies it."
tags: CORE
cwd: "@/tasks/artifacts/{{task-id}}"
---

--- step
id: "analyze"
label: "Analyze Step"
type: "prompt"
timeout: 900
---

Analyze the log for step "{{step_label.output}}" (id: {{step_id.output}}, path: {{step_path.output}}) from task run {{run_id.output}}.

The step's log files are in: {{step_log_path.output}}/

List the directory, then read each log file in order. Each file captures this step's events: user_prompt (the prompt the LLM saw), llm_response (the model's reply), tool_call / tool_result pairs (each tool the model invoked and what came back), and step_end or step_error at the close.

Write a factual reflection of THIS step's execution:
- Was the prompt clear, or did the model spend turns on clarification?
- Were tool calls used appropriately? Wrong names, redundant calls, malformed args?
- Did any specific instruction get systematically misunderstood?
- Did the output meet the step's stated goal, or was it shallow, off-topic, or fabricated?
- If the step errored: what was the proximate cause, and could a clearer prompt or a missing skill have prevented it?

Be specific and factual. Reference concrete log entries. Do NOT fabricate.

--- step
id: "assess"
label: "Assess Skill Need"
dependsOn: "analyze"
type: "prompt"
timeout: 900
---

Based on this reflection of step "{{step_label.output}}" (id: {{step_id.output}}):

{{analyze.output}}

Determine whether a new skill would meaningfully improve future runs of THIS kind of step. A skill is worth creating if there is a clear pattern — something the LLM systematically struggles with on this step (or steps like it) that a targeted instruction set would reliably fix. A skill is NOT needed for one-off errors, network failures, or missing data.

If a skill would help: output a brief describing exactly what the skill should cover — the problem pattern, the target behavior, and what instructions would fix it. Start your response with "SKILL NEEDED:".

If no skill is needed: output "NO SKILL NEEDED" followed by a one-sentence reason.

--- step
id: "skill-recommended"
label: "LLM Recommends a Skill?"
dependsOn: "assess"
type: "condition"
timeout: 900
question: "Does the following assessment recommend creating a skill? {{assess.output}}"
---

--- step
id: "consult-magi"
label: "MAGI — Approve Skill Creation?"
parent: "skill-recommended"
branch: "yes"
type: "magi"
timeout: 900
---

A task step has been analyzed and the following skill brief was written:

{{assess.output}}

Should a new skill be created based on this brief?

--- step
id: "magi-approves-creation"
label: "MAGI Approves Creating a Skill?"
parent: "skill-recommended"
branch: "yes"
dependsOn: "consult-magi"
type: "condition"
timeout: 900
question: "Did MAGI recommend creating a skill?"
---

--- step
id: "design-skill"
label: "Design Skill Draft"
parent: "magi-approves-creation"
branch: "yes"
type: "prompt"
timeout: 900
---

Use the create-skill skill to design a new skill based on this brief:

{{assess.output}}

Output ONLY the complete SKILL.md content (frontmatter + body). Do not create the file yet.

--- step
id: "review-loop"
label: "Review & Refine Skill"
parent: "magi-approves-creation"
branch: "yes"
dependsOn: "design-skill"
type: "until"
timeout: 900
condition: "Did MAGI approve the skill draft? The MAGI verdict will appear at the end of the context — look for CONSENSUS: approve."
maxIterations: 5
---

--- step
id: "current-draft"
label: "Current Draft"
parent: "review-loop"
type: "prompt"
timeout: 900
---

Output the current skill draft verbatim. If a revised version exists below, prefer it; otherwise output the initial design.

Initial design:
{{design-skill.output}}

Most recent revision (empty on first iteration):
{{revise-skill.output?}}

Output ONLY the SKILL.md content, nothing else.

--- step
id: "magi-review"
label: "MAGI Reviews Skill"
parent: "review-loop"
dependsOn: "current-draft"
type: "magi"
timeout: 900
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

--- step
id: "review-approved"
label: "MAGI Approved?"
parent: "review-loop"
dependsOn: "magi-review"
type: "condition"
timeout: 900
question: "Did MAGI approve the skill draft? Look for CONSENSUS: approve."
---

--- step
id: "revise-skill"
label: "Revise Skill"
parent: "review-approved"
branch: "no"
type: "prompt"
timeout: 900
---

Revise the skill draft based on MAGI's feedback.

Current draft:
{{current-draft.output}}

MAGI's feedback:
{{magi-review.output}}

Apply the feedback precisely. Output ONLY the complete revised SKILL.md content (frontmatter + body), nothing else.

--- step
id: "final-approved"
label: "Final Draft Approved?"
parent: "magi-approves-creation"
branch: "yes"
dependsOn: "review-loop"
type: "condition"
timeout: 900
question: "Did the most recent MAGI review approve the skill? Look at this verdict and answer yes or no: {{magi-review.output}}"
---

--- step
id: "create-skill-file"
label: "Create Skill File"
parent: "final-approved"
branch: "yes"
type: "shell"
timeout: 30
---

```bash
node <<'NODE'
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const content = {{current-draft.json}};
const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---/)?.[1] ?? "";
const rawName = frontmatter.match(/^name:\s*["']?([^"'\n]+)["']?\s*$/m)?.[1]?.trim();
if (!rawName) throw new Error("Skill draft frontmatter must include a name field");
const slug = rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
if (!slug) throw new Error("Skill name does not produce a usable directory name");
const assistantDataDir = process.env.CLARA_DATA_DIR || join(homedir(), ".clara");
const path = join(assistantDataDir, "skills", slug, "SKILL.md");
await mkdir(dirname(path), { recursive: true });
await writeFile(path, content, "utf8");
console.log(JSON.stringify({ ok: true, path, bytes: Buffer.byteLength(content, "utf8") }));
NODE
```
