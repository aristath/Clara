---
name: "Soul Update"
enabled: true
schedule: "0 3 * * *"
description: "Use accumulated chat reactions to conservatively update the assistant identity file when warranted."
---

--- step
id: "count-reactions"
label: "Count Unprocessed Reactions"
task: "count-unprocessed-chat-reactions"
---

--- step
id: "has-enough"
label: "Enough Signals? (≥30)"
dependsOn: "count-reactions"
type: "condition"
question: "Is the number in the following output at least 30? Output yes or no only. {{count-reactions.output}}"
---

--- step
id: "fetch-reactions"
label: "Fetch Up To 200 Most Recent Pending Reactions"
parent: "has-enough"
branch: "yes"
task: "fetch-unprocessed-chat-reactions"
---

--- step
id: "read-soul"
label: "Read Current SOUL.md"
parent: "has-enough"
branch: "yes"
dependsOn: "fetch-reactions"
task: "read-current-soul-file"
---

--- step
id: "summarize"
label: "Summarize Reactions"
parent: "has-enough"
branch: "yes"
dependsOn: "read-soul"
task: "summarize-chat-reaction-patterns"
---

--- step
id: "judge"
label: "Judge Whether SOUL.md Change Is Warranted"
parent: "has-enough"
branch: "yes"
dependsOn: "summarize"
task: "judge-soul-update-need"
---

--- step
id: "change-warranted"
label: "Change Warranted?"
parent: "has-enough"
branch: "yes"
dependsOn: "judge"
type: "condition"
question: "Does the following output begin with CHANGE_WARRANTED? Answer yes or no only. {{judge.output}}"
---

--- step
id: "magi-brief"
label: "MAGI — Agree Change Is Warranted?"
parent: "change-warranted"
branch: "yes"
task: "request-magi-soul-update-approval"
---

--- step
id: "magi-agreed-brief"
label: "MAGI Agreed Brief Is Warranted?"
parent: "change-warranted"
branch: "yes"
dependsOn: "magi-brief"
type: "condition"
question: "Did MAGI approve the brief? Look for CONSENSUS: approve (2/3 or 3/3) in the verdict block. Answer yes or no."
---

--- step
id: "review-loop"
label: "Draft & Refine Until MAGI Unanimously Approves"
parent: "magi-agreed-brief"
branch: "yes"
type: "until"
condition: "Did MAGI unanimously approve the SOUL.md revision? Look at the MAGI verdict block in the context and answer yes ONLY if you see TALLY: 3/3. A 2/3 approval is NOT sufficient — answer no."
maxIterations: 5
---

--- step
id: "current-draft"
label: "Draft / Revise SOUL.md"
parent: "review-loop"
task: "draft-revised-soul-file"
---

--- step
id: "magi-review"
label: "MAGI Reviews SOUL.md Draft"
parent: "review-loop"
dependsOn: "current-draft"
task: "review-soul-draft-with-magi"
---

--- step
id: "final-approved"
label: "Final Unanimous MAGI Approval Confirmed?"
parent: "magi-agreed-brief"
branch: "yes"
dependsOn: "review-loop"
type: "condition"
question: "Did the most recent MAGI verdict show TALLY: 3/3 (unanimous approval)? A CONSENSUS: approve with TALLY: 2/3 is NOT sufficient — answer no in that case. Verdict to inspect: {{magi-review.output}}"
---

--- step
id: "backup-soul"
label: "Backup SOUL.md With Timestamp"
parent: "final-approved"
branch: "yes"
task: "backup-current-soul-file"
---

--- step
id: "write-soul"
label: "Write Updated SOUL.md"
parent: "final-approved"
branch: "yes"
dependsOn: "backup-soul"
task: "write-updated-soul-file"
---

--- step
id: "verify-write"
label: "Verify SOUL.md Was Updated"
parent: "final-approved"
branch: "yes"
dependsOn: "write-soul"
task: "verify-soul-file-updated"
---

--- step
id: "mark-processed"
label: "Mark Reactions Processed"
parent: "final-approved"
branch: "yes"
dependsOn: "verify-write"
task: "mark-chat-reactions-processed"
---
