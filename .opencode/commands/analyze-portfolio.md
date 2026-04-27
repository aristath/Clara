---
description: Analyze the full portfolio — fetch data, research each holding, synthesize findings, generate actionable report
agent: build
---

Perform a comprehensive portfolio analysis. Follow the `investment-analyst` skill workflow in order.

## Step 1: Fetch Portfolio Data
Use `webfetch` to call the Sentinel API:
- `webfetch("http://localhost:8000/api/portfolio")` — get portfolio state (positions, cash, allocations)
- `webfetch("http://localhost:8000/api/securities")` — get the security universe

Parse JSON responses. Extract: symbols, quantities, current prices, cash balance, allocations. Verify responses contain expected fields.

## Step 2: Read Existing Analysis
Check `./investments-analysis/` for existing data:
- For each holding: check if `facts.md`, `theories.md`, and `thesis.md` exist
- If files don't exist: first run — do full analysis for that holding
- If files exist: read them to get last analysis date and existing theories
- Read `global/latest-summary.md` for macro context

## Step 3: Research Each Holding (prioritized by portfolio weight)
- Use the `search` tool (SearXNG) — limit to 2-3 queries per holding
- Query 1: Company-specific news
- Query 2: Sector-specific news
- Query 3: Macro context (if relevant)
- Apply the `investment-analyst` skill (Research Methodology section)
- Use the `write` tool to append new facts to `./investments-analysis/securities/<symbol>/facts.md`
- If first run, create the `facts.md` file

## Step 4: Research Macro Events
- Use the `search` tool for: geopolitical news, tech industry news, market/financial news
- Apply the `investment-analyst` skill
- Use the `write` tool to create `./investments-analysis/global/YYYY-MM-DD.md`

## Step 5: SYNTHESIZE AND PRESENT FINDINGS (HUMAN CHECKPOINT)
Before writing any files, present your findings to the user:
- Summarize key developments per holding
- Highlight thesis breaks (if any)
- Show initial recommendations
- Ask: "Proceed with generating the full report and updating state files?"

## Step 6: Generate Report (if user confirms)
Apply the `investment-analyst` skill (Report Formatting section) to produce a very short executive summary. Save to `./investments-analysis/reports/YYYY-MM-DD.md` using the `write` tool. Display the report in-chat.

## Step 7: Update State Files
- Update `theories.md` and `thesis.md` for each holding
- Update `global/latest-summary.md` with aggregated macro context
- Use the `write` tool for all file updates
