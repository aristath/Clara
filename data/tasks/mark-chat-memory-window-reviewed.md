---
name: "Mark Chat Memory Window Reviewed"
type: "prompt"
timeout: 0
description: "Mark a reviewed chat window so it is not processed again."
---
Mark this chat review window as processed.

Review window JSON:
{{item}}

Make exactly one mark_chat_memory_reviewed tool call. Use session_id from the review window JSON and through_message_id from the review window JSON. After the tool result, output it verbatim. Do not call any other tool.