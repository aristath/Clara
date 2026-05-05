---
name: "Search OpenMemory Duplicate Candidates"
type: "prompt"
timeout: 0
description: "Query OpenMemory for records that may duplicate an incoming memory."
---
Search OpenMemory for possible duplicates.

Query:
{{dedup-key.output}}

Make exactly one openmemory_query tool call with query set to the line above, type set to "contextual", and k set to 5. After the tool result, output the result text verbatim. Do not call any other tools.