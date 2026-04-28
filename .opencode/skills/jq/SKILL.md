---
name: jq
description: Parse JSON files using jq — extract fields, filter arrays, navigate nested objects
license: MIT
compatibility: opencode
metadata:
  audience: assistant
  workflow: data-parsing
---

# jq — JSON Parsing with jq

## Finding Webfetch Output Files

When `webfetch` is called, the output is saved to:

```
~/.local/share/opencode/tool-output/tool_<hash>
```

**Note: files have NO extension.** The glob is `tool_*`, not `tool_*.json`.

To find the most recent webfetch output:

```bash
ls -t ~/.local/share/opencode/tool-output/tool_* 2>/dev/null | head -1
```

This lists tool-output files sorted by modification time (newest first), and takes the first one.

If multiple webfetch calls were made in a session, use the file path returned by the specific `webfetch` call output (look for "Full output saved to:" in the tool response).

## Common jq Patterns

### Extract all values from an array

```bash
jq -r '.[].symbol' /path/to/file
```

Returns one value per line:
```
AETF.GR
AAPL.US
AMD.EU
```

### Extract a specific field from the first element

```bash
jq -r '.positions[0].name' /path/to/file
```

### Extract multiple fields from each element

```bash
jq -r '.securities[] | "\(.symbol) \(.name)"' /path/to/file
```

### Filter elements by condition

```bash
jq -r '.securities[] | select(.industry == "Technology") | .symbol' /path/to/file
```

### Get the length of an array

```bash
jq '.securities | length' /path/to/file
```

### Navigate nested objects

```bash
jq -r '.cash.EUR' /path/to/file
```

### Pretty-print for debugging

```bash
jq '.' /path/to/file
```

## Important Notes

- Use `-r` (raw output) to strip quotes from string values
- Use `-c` (compact output) for single-line JSON output
- jq handles large JSON files efficiently — no truncation issues
- If jq returns no output, the path doesn't match the JSON structure
- Always verify the JSON structure first with `jq '.'` before writing extraction filters

## Workflow

1. Find the webfetch output file: `ls -t ~/.local/share/opencode/tool-output/tool_* 2>/dev/null | head -1`
2. Verify the structure: `jq '.' /path/to/file | head -50`
3. Extract what you need: `jq -r '.<filter>' /path/to/file`
4. Use the extracted data in subsequent steps
