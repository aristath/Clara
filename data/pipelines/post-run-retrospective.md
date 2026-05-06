---
name: "Post-Run Retrospective"
enabled: false
schedule: null
description: "Analyze pipeline step logs and create a skill only when repeated behavior justifies it."
---

--- step
id: "analyze"
label: "Analyze Step"
task: "analyze-pipeline-step-run-log"
---

--- step
id: "assess"
label: "Assess Skill Need"
dependsOn: "analyze"
task: "assess-pipeline-step-skill-need"
---

--- step
id: "skill-recommended"
label: "LLM Recommends a Skill?"
dependsOn: "assess"
type: "condition"
question: "Does the following assessment recommend creating a skill? {{assess.output}}"
---

--- step
id: "consult-magi"
label: "MAGI — Approve Skill Creation?"
parent: "skill-recommended"
branch: "yes"
task: "request-magi-skill-creation-approval"
---

--- step
id: "magi-approves-creation"
label: "MAGI Approves Creating a Skill?"
parent: "skill-recommended"
branch: "yes"
dependsOn: "consult-magi"
type: "condition"
question: "Did MAGI recommend creating a skill?"
---

--- step
id: "design-skill"
label: "Design Skill Draft"
parent: "magi-approves-creation"
branch: "yes"
task: "draft-skill-from-step-retrospective"
---

--- step
id: "review-loop"
label: "Review & Refine Skill"
parent: "magi-approves-creation"
branch: "yes"
dependsOn: "design-skill"
type: "until"
condition: "Did MAGI approve the skill draft? The MAGI verdict will appear at the end of the context — look for CONSENSUS: approve."
maxIterations: 5
---

--- step
id: "current-draft"
label: "Current Draft"
parent: "review-loop"
task: "select-current-skill-draft-for-review"
---

--- step
id: "magi-review"
label: "MAGI Reviews Skill"
parent: "review-loop"
dependsOn: "current-draft"
task: "review-skill-draft-with-magi"
---

--- step
id: "review-approved"
label: "MAGI Approved?"
parent: "review-loop"
dependsOn: "magi-review"
type: "condition"
question: "Did MAGI approve the skill draft? Look for CONSENSUS: approve."
---

--- step
id: "revise-skill"
label: "Revise Skill"
parent: "review-approved"
branch: "no"
task: "revise-skill-draft-from-magi-feedback"
---

--- step
id: "final-approved"
label: "Final Draft Approved?"
parent: "magi-approves-creation"
branch: "yes"
dependsOn: "review-loop"
type: "condition"
question: "Did the most recent MAGI review approve the skill? Look at this verdict and answer yes or no: {{magi-review.output}}"
---

--- step
id: "create-skill-file"
label: "Create Skill File"
parent: "final-approved"
branch: "yes"
task: "write-approved-skill-file"
---

--- step
id: "cleanup"
label: "Cleanup Step Log"
dependsOn: "skill-recommended"
task: "remove-retrospective-step-log"
---
