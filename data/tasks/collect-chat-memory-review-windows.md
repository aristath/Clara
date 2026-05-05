---
name: "Collect Chat Memory Review Windows"
type: "prompt"
timeout: 0
description: "Find chat windows that are old enough and ready for durable-memory review."
---
Collect chat windows that need durable memory review.

Make exactly one list_chat_memory_review_candidates tool call with limit 4, window_messages 16, and older_than_minutes 45. After the tool result, output the JSON array verbatim. Do not add prose.