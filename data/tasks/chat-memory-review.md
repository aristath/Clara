---
name: "Review Chats for Memories"
enabled: false
schedule: "17 */3 * * *"
description: "Review recent chat windows for durable memories and store useful candidates after deduplication."
---

--- step
id: "collect-review-windows"
label: "Collect Review Windows"
type: "prompt"
timeout: 900
---

Collect chat windows that need durable memory review.

Make exactly one list_chat_memory_review_candidates tool call with limit 4, window_messages 16, and older_than_minutes 45. After the tool result, output the JSON array verbatim. Do not add prose.

--- step
id: "review-windows"
label: "Review Each Window"
dependsOn: "collect-review-windows"
type: "loop"
stepId: "collect-review-windows"
parseAs: "json-array"
concurrency: 1
---

--- step
id: "extract-memory-candidates"
label: "Extract Memory Candidates"
parent: "review-windows"
type: "prompt"
timeout: 900
output: "json"
---

Extract durable memory candidates from this one chat window.

Review window JSON:
{{item}}

Task:
Return ONLY a JSON array of strings.

Include a memory only when it is likely useful weeks or months later, such as:
- a stable user preference, constraint, habit, goal, project, relationship, health/finance context, or recurring instruction
- a decision the user made that should influence future assistance
- a correction about the user, their household, or an ongoing project

Do not include:
- transient plans, greetings, one-off troubleshooting details, model/tool errors, or assistant opinions
- raw chat excerpts
- guesses not directly supported by the transcript

Each memory string must be self-contained, third-person, and under 45 words. If nothing should be saved, return []. Do not call tools.

--- step
id: "store-memory-candidates"
label: "Store Extracted Memories"
parent: "review-windows"
dependsOn: "extract-memory-candidates"
type: "loop"
stepId: "extract-memory-candidates"
parseAs: "json-array"
concurrency: 1
---

--- step
id: "dedup-store-memory"
label: "Dedup Store Memory"
parent: "store-memory-candidates"
type: "shell"
timeout: 30
---

```bash
ASSISTANT_MEMORY=$(cat <<'ASSISTANT_MEMORY_EOF'
{{item}}
ASSISTANT_MEMORY_EOF
)
export ASSISTANT_MEMORY

node <<'NODE'
const base = (process.env.ASSISTANT_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const memory = process.env.ASSISTANT_MEMORY || "";

if (!memory || !String(memory).trim()) {
	throw new Error("memory input is required");
}

const response = await fetch(`${base}/api/memory/dedup-store`, {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ memory }),
	signal: AbortSignal.timeout(25_000),
});

const text = await response.text();
if (!response.ok) {
	console.error(text);
	process.exit(1);
}
console.log(text);
NODE
```

--- step
id: "mark-window-reviewed"
label: "Mark Window Reviewed"
parent: "review-windows"
dependsOn: "store-memory-candidates"
type: "prompt"
timeout: 900
---

Mark this chat review window as processed.

Review window JSON:
{{item}}

Make exactly one mark_chat_memory_reviewed tool call. Use session_id from the review window JSON and through_message_id from the review window JSON. After the tool result, output it verbatim. Do not call any other tool.
