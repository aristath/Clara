---
name: "Review Chats for Memories"
enabled: false
schedule: "17 */3 * * *"
description: "Review recent chat windows for durable memories and store useful candidates after deduplication."
---

--- step
id: "collect-review-windows"
label: "Collect Review Windows"
task: "collect-chat-memory-review-windows"
---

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
task: "extract-durable-chat-memory-candidates"
---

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
task: "dedup-store-openmemory-memory"
input.memory: "{{item}}"
---

--- step
id: "mark-window-reviewed"
label: "Mark Window Reviewed"
parent: "review-windows"
dependsOn: "store-memory-candidates"
task: "mark-chat-memory-window-reviewed"
---
