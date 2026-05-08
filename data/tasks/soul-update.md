---
name: "Soul Update"
enabled: true
schedule: "0 3 * * *"
description: "Use accumulated chat reactions to conservatively update the assistant identity file when warranted."
---

--- step
id: "count-reactions"
label: "Count Unprocessed Reactions"
type: "shell"
timeout: 900
---

```bash
sqlite3 @/.sessions.sqlite "SELECT COUNT(*) FROM reactions WHERE processed = 0"
```

--- step
id: "has-enough"
label: "Enough Signals? (≥30)"
dependsOn: "count-reactions"
type: "condition"
timeout: 900
question: "Is the number in the following output at least 30? Output yes or no only. {{count-reactions.output}}"
---

--- step
id: "fetch-reactions"
label: "Fetch Up To 200 Most Recent Pending Reactions"
parent: "has-enough"
branch: "yes"
type: "shell"
timeout: 900
---

```bash
sqlite3 @/.sessions.sqlite -json "SELECT r.type, m.content AS message_content, (SELECT json_group_array(json_object('role', c.role, 'content', c.content)) FROM messages c WHERE c.session_id = m.session_id AND c.id BETWEEN m.id - 5 AND m.id + 5 ORDER BY c.created_at ASC) AS context_window FROM reactions r JOIN messages m ON m.id = r.message_id WHERE r.processed = 0 ORDER BY r.created_at DESC LIMIT 200"
```

--- step
id: "read-soul"
label: "Read Current SOUL.md"
parent: "has-enough"
branch: "yes"
dependsOn: "fetch-reactions"
type: "shell"
timeout: 900
---

```bash
cat @/identity/SOUL.md
```

--- step
id: "summarize"
label: "Summarize Reactions"
parent: "has-enough"
branch: "yes"
dependsOn: "read-soul"
type: "prompt"
timeout: 900
---

You are reviewing a set of user reactions to an AI assistant's past responses. Each reaction includes the reacted-to message and the surrounding conversation context.

Reactions data:
{{fetch-reactions.output}}

Reaction types:
- heart = the user loved this response
- thumbs_up = the user found this response good or helpful
- thumbs_down = the user disliked this response or found it unhelpful

Your task: read each reaction carefully, considering the full context window (not just the reacted message in isolation). Identify patterns across the full set — individual reactions are noise, patterns are signal.

Write two clearly labeled summaries:

## What the user consistently liked
Describe the patterns across positively reacted responses. Be specific: tone, length, format, level of directness, use of examples, when opinions were offered, etc. Reference specific examples to support each pattern.

## What the user consistently disliked
Describe the patterns across negatively reacted responses. Same level of specificity. Reference examples.

Do not editorialize. Stick to what the data shows.

--- step
id: "judge"
label: "Judge Whether SOUL.md Change Is Warranted"
parent: "has-enough"
branch: "yes"
dependsOn: "summarize"
type: "prompt"
timeout: 900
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

--- step
id: "change-warranted"
label: "Change Warranted?"
parent: "has-enough"
branch: "yes"
dependsOn: "judge"
type: "condition"
timeout: 900
question: "Does the following output begin with CHANGE_WARRANTED? Answer yes or no only. {{judge.output}}"
---

--- step
id: "mark-processed-no-change"
label: "Mark Reactions Processed — No Change Needed"
parent: "change-warranted"
branch: "no"
type: "shell"
timeout: 900
---

```bash
sqlite3 @/.sessions.sqlite "UPDATE reactions SET processed = 1 WHERE processed = 0"
```

--- step
id: "magi-brief"
label: "MAGI — Agree Change Is Warranted?"
parent: "change-warranted"
branch: "yes"
type: "magi"
timeout: 900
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

--- step
id: "magi-agreed-brief"
label: "MAGI Agreed Brief Is Warranted?"
parent: "change-warranted"
branch: "yes"
dependsOn: "magi-brief"
type: "condition"
timeout: 900
question: "Did MAGI approve the brief? Look for CONSENSUS: approve (2/3 or 3/3) in the verdict block. Answer yes or no."
---

--- step
id: "mark-processed-brief-rejected"
label: "Mark Reactions Processed — Brief Rejected"
parent: "magi-agreed-brief"
branch: "no"
type: "shell"
timeout: 900
---

```bash
sqlite3 @/.sessions.sqlite "UPDATE reactions SET processed = 1 WHERE processed = 0"
```

--- step
id: "review-loop"
label: "Draft & Refine Until MAGI Unanimously Approves"
parent: "magi-agreed-brief"
branch: "yes"
type: "until"
timeout: 900
condition: "Did MAGI unanimously approve the SOUL.md revision? Look at the MAGI verdict block in the context and answer yes ONLY if you see TALLY: 3/3. A 2/3 approval is NOT sufficient — answer no."
maxIterations: 5
---

--- step
id: "current-draft"
label: "Draft / Revise SOUL.md"
parent: "review-loop"
type: "prompt"
timeout: 900
---

Produce a complete revised SOUL.md.

Change brief (what to change and why):
{{judge.output}}

Original SOUL.md (the starting point — do not lose what is already working):
{{read-soul.output}}

Most recent MAGI review of a previous draft (empty on the first iteration):
{{magi-review.output?}}

Most recent draft you produced (empty on the first iteration):
{{current-draft.output?}}

If there is no previous review or draft, this is the first iteration: implement the brief faithfully against the original SOUL.md.

If MAGI's review above contains feedback or rejection, take it into account precisely and produce a revised SOUL.md that addresses every point.

Output ONLY the complete SOUL.md content, verbatim, starting from the very first line. No preamble, no explanation, no commentary, no code fences, no backticks.

--- step
id: "magi-review"
label: "MAGI Reviews SOUL.md Draft"
parent: "review-loop"
dependsOn: "current-draft"
type: "magi"
timeout: 900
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

--- step
id: "final-approved"
label: "Final Unanimous MAGI Approval Confirmed?"
parent: "magi-agreed-brief"
branch: "yes"
dependsOn: "review-loop"
type: "condition"
timeout: 900
question: "Did the most recent MAGI verdict show TALLY: 3/3 (unanimous approval)? A CONSENSUS: approve with TALLY: 2/3 is NOT sufficient — answer no in that case. Verdict to inspect: {{magi-review.output}}"
---

--- step
id: "mark-processed-draft-rejected"
label: "Mark Reactions Processed — Draft Not Approved"
parent: "final-approved"
branch: "no"
type: "shell"
timeout: 900
---

```bash
sqlite3 @/.sessions.sqlite "UPDATE reactions SET processed = 1 WHERE processed = 0"
```

--- step
id: "backup-soul"
label: "Backup SOUL.md With Timestamp"
parent: "final-approved"
branch: "yes"
type: "shell"
timeout: 900
---

```bash
cp @/identity/SOUL.md @/identity/SOUL.md.$(date +%Y%m%d-%H%M%S).bak
```

--- step
id: "write-soul"
label: "Write Updated SOUL.md"
parent: "final-approved"
branch: "yes"
dependsOn: "backup-soul"
type: "shell"
timeout: 30
---

```bash
node <<'NODE'
import { writeFile } from "node:fs/promises";

const content = {{current-draft.json}};
await writeFile("@/identity/SOUL.md", content, "utf8");
console.log(JSON.stringify({ ok: true, path: "@/identity/SOUL.md", bytes: Buffer.byteLength(content, "utf8") }));
NODE
```

--- step
id: "verify-write"
label: "Verify SOUL.md Was Updated"
parent: "final-approved"
branch: "yes"
dependsOn: "write-soul"
type: "shell"
timeout: 900
---

```bash
test $(( $(date +%s) - $(stat -c %Y @/identity/SOUL.md) )) -lt 120 && echo 'verified' || (echo 'SOUL.md mtime unchanged — write_file was not called' && exit 1)
```

--- step
id: "mark-processed"
label: "Mark Reactions Processed"
parent: "final-approved"
branch: "yes"
dependsOn: "verify-write"
type: "shell"
timeout: 900
---

```bash
sqlite3 @/.sessions.sqlite "UPDATE reactions SET processed = 1 WHERE processed = 0"
```
