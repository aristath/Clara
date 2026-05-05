---
name: "Reinforce Duplicate OpenMemory Record"
type: "prompt"
timeout: 0
description: "Boost an existing OpenMemory record when a visible duplicate id is found."
---
Reinforce the duplicate OpenMemory record.

Duplicate decision:
{{classify.output}}

Extract the id from the DUPLICATE_WITH_ID line. Make exactly one openmemory_reinforce tool call with that id and boost 0.05. After the tool result, output exactly: Duplicate found; reinforced existing memory.