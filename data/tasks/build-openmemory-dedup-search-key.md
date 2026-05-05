---
name: "Build OpenMemory Dedup Search Key"
type: "prompt"
timeout: 0
description: "Create a compact lookup query for finding duplicate OpenMemory records."
---
Build a compact OpenMemory lookup query for this memory.

Memory:
{{memory.output}}

Output exactly one line, under 25 words. Include the main entity/symbol/topic and the durable claim. Omit boilerplate dates unless the date is part of the claim. Do not call tools.