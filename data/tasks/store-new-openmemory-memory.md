---
name: "Store New OpenMemory Memory"
type: "prompt"
timeout: 0
description: "Store an incoming memory in OpenMemory after deduplication classifies it as new."
---
Store this new memory in OpenMemory.

Memory:
{{memory.output}}

Make exactly one openmemory_store tool call with content set to the full memory above and type set to "contextual". After the tool result, output exactly: Stored memory.