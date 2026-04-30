---
name: compile-wiki
description: Compile raw source documents into structured wiki pages optimised for agent consumption. Use this when the user wants to transform fetched docs or notes into a dense, well-organised reference that can be loaded as context.
---

# Compile Wiki

Read source documents and write structured wiki pages to a target directory.

## Source and output

- **Source**: a directory of raw markdown files (e.g. `/home/aristath/assistant/data/raw/<topic>/`)
- **Output**: `/home/aristath/assistant/data/wiki/<topic>/`

Create the output directory first:

```
run_shell command="mkdir -p /home/aristath/assistant/data/wiki/<topic>"
```

## Step 1 — Read all source files

List and read every file in the source directory. Do not skip any.

```
run_shell command="find /home/aristath/assistant/data/raw/<topic> -name '*.md' | sort"
```

Read each file with `read_file`.

## Step 2 — Identify distinct concepts

Group the source material into distinct concepts — one wiki page per concept. A concept is a coherent unit of knowledge (a feature, a config namespace, an API surface, a workflow). Avoid one-page-per-source-file if multiple source files cover the same concept.

## Step 3 — Write wiki pages

For each concept, write a wiki page to `wiki/<topic>/<concept>.md`.

Pages must be:
- **Dense and precise** — written for an LLM reading it as context, not a human tutorial; no padding, no encouraging language
- **Complete** — if the source lists 10 config fields, the wiki page lists all 10; do not drop specifics
- **Structured** — clear headings, concrete examples, code blocks where relevant
- **Factual** — do not invent information not present in the source

```
write_file path="/home/aristath/assistant/data/wiki/<topic>/<concept>.md" content="..."
```

## Step 4 — Write the index

Write `wiki/<topic>/index.md` containing:
- Every page with its filename and a one-line description of what it covers
- Key cross-references between pages (e.g. "config fields reference the types defined in types.md")
- A section flagging anything ambiguous, contradictory, or absent from the source

```
write_file path="/home/aristath/assistant/data/wiki/<topic>/index.md" content="..."
```

## Step 5 — Report

List the pages written and any gaps or ambiguities flagged in the index.
