# Sentinel API Reference

The Sentinel API is a RESTful web service running on port `8000` by default. All endpoints are prefixed with `/api`. Interactive Swagger UI is at `/docs` and ReDoc at `/redoc`.

## Endpoint Index

| Page | Base Path | Purpose |
|------|-----------|---------|
| [System](system.md) | `/api/health`, `/api/version` | Health check and version |
| [Settings](settings.md) | `/api/settings` | Application configuration |
| [LED Display](led.md) | `/api/led` | Hardware LED controller and bridge health |
| [Portfolio](portfolio.md) | `/api/portfolio` | Portfolio state, sync, CAGR, P&L history |
| [Allocation Targets](allocation-targets.md) | `/api/allocation-targets` | Geography and industry target weights |
| [Allocation](allocation.md) | `/api/allocation` | Current vs target allocation data |
| [Securities](securities.md) | `/api/securities` | Security universe management and price history |
| [Prices](prices.md) | `/api/prices` | Bulk price sync |
| [Unified View](unified.md) | `/api/unified` | Merged per-security dashboard data |
| [Trades](trades.md) | `/api/trades` | Trade history |
| [Cash Flows](cashflows.md) | `/api/cashflows` | Cash flow summary |
| [Trading Actions](trading-actions.md) | `/api/securities/{symbol}/buy\|sell` | Direct buy/sell execution |
| [Planner](planner.md) | `/api/planner` | Trade recommendations and ideal allocations |
| [Jobs](jobs.md) | `/api/jobs` | Scheduler management and job history |
| [Backup](backup.md) | `/api/backup` | Cloudflare R2 backup |
| [Cache](cache.md) | `/api/cache` | In-memory cache stats and eviction |
| [Backtest](backtest.md) | `/api/backtest` | Historical simulation via SSE |
| [Exchange Rates](exchange-rates.md) | `/api/exchange-rates` | FX rate management |
| [Markets](markets.md) | `/api/markets` | Exchange open/closed status |
| [Meta](meta.md) | `/api/meta` | Category metadata |
| [Pulse](pulse.md) | `/api/pulse` | Active-security labels for Pulse feature |

## Key Cross-References

- **Settings** embeds `exchange_rates` and `led_bridge_health` snapshots — see [exchange-rates](exchange-rates.md) and [led](led.md) for dedicated endpoints.
- **Portfolio** and **Allocation** share allocation data; [portfolio/allocations](portfolio.md#apiportfolioallocations) returns current/target/deviation while [allocation](allocation.md) serves radar chart display and bulk target management.
- **Unified View** merges data from [portfolio](portfolio.md), [securities](securities.md), [planner](planner.md), and [allocation](allocation.md) into a single per-security dashboard payload.
- **Planner** reads [allocation targets](allocation-targets.md) and [portfolio](portfolio.md) state to generate trade recommendations.
- **Jobs** drive background syncs for [portfolio](portfolio.md), [prices](prices.md), [trades](trades.md), [cashflows](cashflows.md), and [exchange-rates](exchange-rates.md).
- **Trading Actions** respect the `trading_mode` setting from [settings](settings.md); `research` mode blocks real orders.
- **Backtest** uses the same Planner and trading logic as production but runs in an isolated in-memory database.
