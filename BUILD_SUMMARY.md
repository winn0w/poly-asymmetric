# Poly Asymmetric — Build Summary

**Built**: 2026-02-04  
**Status**: ✅ Fully operational — scanner, Gemini analyzer, paper trader, and dashboard all running

## Architecture

```
Scanner (5min interval) → Gemini Analyzer → Paper Trader → PostgreSQL → Dashboard
```

## What Was Built

### 1. Scanner Improvements (`src/scanner/market-scanner.js`)
- **`minDaysToExpiry` filter** (default: 3 days) — excludes markets about to expire where prices naturally hit extremes
- **Category weight system** — geopolitics/economics/politics: 2x multiplier; tech: 1.5x; sports/social: 0.5x
- **Price sweet spot** — only flags YES prices between 0.5¢ and 15¢ (the asymmetric opportunity zone)
- **`minPriceForOpportunity`** (0.5¢ floor) — excludes illiquid sub-penny markets
- **Result**: Reduced noise from 464 to ~334 candidates, with better signal quality

### 2. Database (`src/db/db.js`, `src/db/schema.sql`)
- PostgreSQL at localhost:5432, database: `poly_asymmetric`
- Tables: `scan_runs`, `market_snapshots`, `opportunities`, `paper_trades`
- Full index coverage for dashboard queries
- Auto-creates tables on first run

### 3. Gemini Analyzer (`src/analyzer/gemini-analyzer.js`)
- Uses `gemini-2.0-flash` via Google GenAI SDK
- Structured prompts with market context, dynamics, and signals
- Returns: estimated probability, confidence, reasoning, recommendation, catalysts
- Edge calculation: |geminiProb - marketPrice|
- Thresholds: minEdge=10%, minConfidence=60%
- Rate-limited batch processing (5 concurrent, 2s between batches)

### 4. Paper Trading Engine (`src/executor/paper-trader.js`)
- Tiered position sizing based on edge × confidence (Kelly-inspired)
  - Edge ≥30% + Conf ≥80%: Full position ($100)
  - Edge ≥20% + Conf ≥70%: 70% ($70)
  - Edge ≥15% + Conf ≥60%: 50% ($50)
  - Edge ≥10% + Conf ≥50%: 30% ($30)
- Exit rules: 3x take-profit, 50% stop-loss, 30-day time limit
- Max 10 positions, $1000 total exposure
- Deduplication: one position per market

### 5. Dashboard (`src/dashboard/`)
- Express server on port 3002
- Dark-themed SPA with 4 pages:
  - **Overview**: Stats cards + top opportunities
  - **Opportunities**: Full list with Gemini analysis
  - **Trades**: Paper trade history with P&L
  - **Scan History**: Scan run metadata
- Auto-refreshes every 60 seconds
- Category badges, score bars, time-ago formatting

### 6. Orchestrator (`src/index.js`)
- Runs full pipeline every 5 minutes
- Scan → Snapshot → Save opportunities → Gemini (top 10) → Trade → Check exits
- Graceful shutdown on SIGINT/SIGTERM
- Error isolation (each step catches independently)

### 7. Systemd Service
- `/etc/systemd/system/poly-asymmetric.service`
- Auto-restart on failure, enabled at boot
- Memory limit: 512M, CPU limit: 50%

## First Run Results

**Scan #1** (2026-02-04 17:31 UTC):
- 190 events scanned, 3745 markets analyzed
- 791 markets skipped (expiring soon)
- 334 opportunity candidates found
- 10 analyzed by Gemini
- **1 trade opened**: Thailand Legislative Election — Pheu Thai Party YES
  - Entry: 1.9¢, $50 position, 2,631 shares
  - Gemini edge: 33.1% (estimates 35% vs market 1.9%)
  - Take profit: 5.7¢ (3x), Stop loss: 0.95¢ (50%)

## Configuration

All thresholds configurable in `src/config/defaults.js` or via environment variables.

Key settings:
- `MIN_EVENT_VOLUME`: $1M (event total volume)
- `MIN_LIQUIDITY`: $20K (market liquidity)
- `MIN_DAYS_TO_EXPIRY`: 3 days
- `EXTREME_LOW_PRICE`: 15¢ (ceiling)
- `MIN_PRICE_FOR_OPPORTUNITY`: 0.5¢ (floor)
- `MIN_EDGE`: 10%
- `MIN_CONFIDENCE`: 60%

## How to Operate

```bash
# Start/stop service
sudo systemctl start poly-asymmetric
sudo systemctl stop poly-asymmetric
sudo journalctl -u poly-asymmetric -f   # Live logs

# Dashboard
http://localhost:3002

# Run scanner manually
cd ~/poly-asymmetric
GEMINI_API_KEY=... node src/scanner/run.js

# Database
sudo -u postgres psql poly_asymmetric
```

## Philosophy

> "不去赌事件是否真实发生，赚取市场中不理性极端定价的钱"
> 
> Don't bet on outcomes — profit from irrational extreme pricing.
> Quality over quantity. Few trades, high ROI.
> Fish where fish are plentiful.
