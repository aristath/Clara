---
name: investment-analyst
description: Comprehensive investment analysis — fetch sentinel API data, research companies/sectors/macro, synthesize findings into thesis, produce short executive reports
license: MIT
compatibility: opencode
metadata:
  audience: investor
  workflow: portfolio-analysis
---

# Investment Analyst Workflow

## IMPORTANT DISCLAIMERS
- **This is NOT professional financial advice.** All analysis is for informational purposes only.
- **NEVER fabricate financial data.** Only use data from the sentinel API, SearXNG search results, or publicly available sources. If data is unavailable, state "data not available" rather than estimating.
- **Always verify API responses.** Check that sentinel API responses contain expected fields (positions, cash, allocations). If a response looks malformed or incomplete, note the issue and continue with available data.
- **Detect stale state.** Before writing to existing markdown files, check their modification dates. If a file hasn't been updated in >30 days, treat it as potentially stale and re-verify key facts.

---

## EXECUTION WORKFLOW

Follow this numbered workflow in order. Embedded context appears at the point of use.

### 0. Fetch Portfolio Data (Sentinel API)

Use `webfetch` to call the Sentinel REST API at `http://localhost:8000/api`:

**`GET /api/portfolio`** — Full portfolio state
```
webfetch("http://localhost:8000/api/portfolio")
```
Expected response shape:
```json
{
  "positions": [{"symbol": "AAPL.US", "quantity": 5, "current_price": 270.94, "value_eur": 1354.70, "profit_pct": 69.34}],
  "cash": {"EUR": 1200.00, "USD": 350.00},
  "total_cash_eur": 1499.43,
  "allocations": {"by_security": {"AAPL.US": 0.048}, "by_geography": {"US": 0.160}, "by_industry": {"Technology": 0.547}}
}
```
Extract: symbols, quantities, current prices, cash balance, allocations. Parse JSON response body.

**`GET /api/securities`** — Security universe
```
webfetch("http://localhost:8000/api/securities")
```
Expected response: Array of `{symbol, name, currency, geography, industry, active, allow_buy, allow_sell}`.

**`GET /api/securities/{symbol}/prices`** — Historical prices (per security)
```
webfetch("http://localhost:8000/api/securities/AAPL.US/prices?days=365")
```
Expected response: Array of `{symbol, date, open, high, low, close, volume}` (newest first).

**`GET /api/cashflows`** — Cash flow summary
```
webfetch("http://localhost:8000/api/cashflows")
```
Expected response: `{deposits, withdrawals, dividends, taxes, fees, net_deposits, total_profit}`.

**API Notes:**
- Cash balance is in `/api/portfolio` under `cash` field — no separate cash endpoint.
- Prices are per-security, not bulk.
- If webfetch returns an error, note it and continue with other available data.
- Verify responses contain expected fields before using them.

### 1. Read Existing Analysis State

Check `./investments-analysis/` for existing data:
- For each holding: check if `facts.md`, `theories.md`, and `thesis.md` exist
- If files DON'T exist → first run for this holding, do full analysis (no incremental filtering)
- If files DO exist → read them to get last analysis date and existing theories
- Read `global/latest-summary.md` for macro context

### 2. Research Each Holding (Prioritized by Weight)

For each holding, starting with the largest by portfolio weight:

**Search budget: max 2-3 SearXNG queries per holding.**

- **Query 1 — Company-specific:** Recent news (earnings, product launches, leadership changes, M&A, financial health)
- **Query 2 — Sector-specific:** Industry trends, competitive landscape, sector rotation
- **Query 3 — Macro context (if relevant):** Interest rates, inflation, geopolitical events affecting this sector

Apply incremental analysis:
1. Read existing `facts.md` for the symbol — note the last date
2. Only search for NEW facts after the last date
3. Compare new facts against existing theories
4. Flag any contradictions (thesis breaks)

Write facts as dated entries: `### YYYY-MM-DD`. Each fact should be concise, sourced, and verifiable.
Use the `write` tool to append to `./investments-analysis/securities/<symbol>/facts.md`.

### 3. Research Macro Events

Use the `search` tool for:
- Geopolitical news (wars, trade policies, sanctions, elections)
- Tech industry news (AI, semiconductors, regulation)
- Market/financial news (rates, inflation, GDP, currency movements)

Write to `./investments-analysis/global/YYYY-MM-DD.md` using dated entries.

### 4. Holistic Synthesis

Map each significant event/finding to specific holdings:
- Identify correlations between holdings (e.g., TSMC benefits from both Apple and NVIDIA)
- Spot "monopoly threads" — companies serving as common infrastructure across multiple holdings
- Consider second-order effects (e.g., Iran closing Strait of Hormuz → fossil fuel prices up → MOH.GR benefits)

### 5. Theory Management

For each holding, evaluate existing theories against new facts:
- Update theories that are still valid
- Flag theories contradicted by new facts (thesis breaks)
- Generate new theories from patterns in the data
- Write updated `theories.md` and `thesis.md` files

### 6. Time-Horizon Recommendations

For each holding, produce:
- **Current thesis status:** bullish / neutral / bearish
- **Time horizon:** short (<3mo), mid (3-12mo), long (12+mo)
- **Key catalysts to watch**
- **Key risks to monitor**
- **Actionable recommendation:** buy / sell / hold / monitor

### 7. Generate Report

Produce a VERY SHORT executive summary (1-2 pages max):

```
# Portfolio Analysis Report — YYYY-MM-DD

## Executive Summary
3-5 bullet points covering the most important findings.

## Portfolio Overview
- Total holdings: N
- Cash available: $X (from /api/portfolio)
- Key theme: [one sentence]

## Per-Holding Highlights
For each holding (brief, 1-2 sentences each):
- **SYMBOL**: [key development] → [recommendation]

## Macro Context
2-3 bullet points on the most significant macro events.

## Actionable Recommendations
- **Immediate** (this week): [specific actions]
- **Near-term** (this month): [specific actions]
- **Watch list**: [developments to monitor]

## Notes
- Cash constraints, affordability, timing considerations
- Things to revisit next analysis cycle
```

Rules: Be concise. Every sentence must add value. No fluff. Use bullet points. If nothing to recommend, say "No action recommended at this time."

Save report to `./investments-analysis/reports/YYYY-MM-DD.md` using the `write` tool.

### 8. Update State Files

- Update `theories.md` and `thesis.md` for each holding
- Update `global/latest-summary.md` with aggregated macro context
- Use the `write` tool for all file updates
