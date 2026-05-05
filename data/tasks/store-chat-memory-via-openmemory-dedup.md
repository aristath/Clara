---
name: "Store Chat Memory Through OpenMemory Deduplication"
type: "prompt"
timeout: 0
description: "Send one candidate memory through the OpenMemory deduplication store pipeline."
---
Store this candidate memory through the existing deduplication pipeline.

Candidate memory:
{{item}}

Make exactly one run_pipeline tool call with pipeline set to "OpenMemory Dedup Store" and inputs set to an object with memory equal to the candidate memory above. After the tool result, output the result text verbatim. Do not call any other tool.