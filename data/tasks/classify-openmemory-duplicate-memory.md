---
name: "Classify OpenMemory Duplicate Memory"
type: "prompt"
timeout: 0
description: "Decide whether an incoming memory is new, duplicated, or blocked by a failed search."
---
Decide whether the incoming memory is already represented by one of the candidate memories.

Incoming memory:
{{memory.output}}

Candidate memories from OpenMemory:
{{search-candidates.output}}

Rules:
- If the search failed or returned an error, output exactly: SEARCH_FAILED
- Output DUPLICATE_WITH_ID <id> if a candidate records the same durable fact, preference, instruction, thesis, or source-backed observation and the candidate id is visible.
- Output exactly DUPLICATE_NO_ID if a duplicate exists but no id is visible.
- Output exactly NEW if the incoming memory adds a materially different fact, a different source-backed observation, a different thesis, or a changed value.
- Leading stored dates and minor wording differences do not make a memory new.

Output exactly one line. Do not call tools. Do not explain.