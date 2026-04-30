# Workflow Run Issues

From run: `76047091-62e6-4e9e-890e-af705a2be603` / `2026-04-30T03-48-38-726Z.jsonl`

## 1. Context overflow on first loop iteration

The first security in the research loop failed immediately:
```
400: request (242,146 tokens) exceeds context size (131,072 tokens)
```
The full securities universe response was still in context when the loop began.

## 2. `db_query` tool not available in workflow steps

Securities reported: `"db_query not available — no SQLite/database tool found"`. Facts couldn't be stored; only OpenMemory notes were saved. The workflow step had no `databases` config, so the tool was never added.

## 3. XML-format tool call parse errors

Three securities (BAE Systems, CATL, Safran) failed with:
```
Failed to parse input at pos 42: <tool_call>
<function=web_url_read>
...
```
The model occasionally emits XML-format tool calls instead of JSON. The executor can't parse these.

## 4. `research-macro` loop ran only 1 iteration

`identify-themes` produced multiple themes but the macro research loop completed after just 1 iteration. That single iteration produced no useful output (model responded "I'd be happy to help... However" without doing any searches).

## 5. Several securities returned empty output

At least 5 of 17 iterations produced empty strings — no research stored, no explanation logged. Silent failures with no error.
