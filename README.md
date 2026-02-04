# Poly Asymmetric

**Polymarket Asymmetric Opportunity Capture Engine**

Scans Polymarket for mispriced events, uses Gemini AI to assess true probabilities, and executes paper trades on high-edge opportunities.

## Philosophy
> 在水多鱼多的地方捕鱼 — Fish where the fish are.

We avoid competing with quants in high-frequency markets. Instead, we capture **extreme mispricing** in large event markets where:
- Market pricing is driven by emotion, not analysis
- A single news event can dramatically shift probabilities
- Information asymmetry creates opportunities

## Architecture

```
Scanner (every 5 min)
  → Filters: volume, liquidity, expiry, category
  → Detects: extreme pricing, price disruptions, volume spikes
  ↓
Gemini Analyzer
  → Estimates true probability
  → Calculates edge = |true_prob - market_price|
  → Recommends: buy_yes / buy_no / pass
  ↓
Paper Trader
  → Position sizing based on edge + confidence
  → Take profit: 3x entry price
  → Stop loss: 50% drawdown
  → Max hold: 30 days
  ↓
Dashboard (port 3002)
  → Real-time opportunities, trades, P&L
```

## Quick Start

```bash
# Install
npm install

# Configure
cp .env.example .env  # Edit with your API keys

# Run
npm start              # Full system
npm run scan           # Scanner only (debug)
```

## Tech Stack
- **Runtime**: Node.js 22 (ESM)
- **AI**: Gemini 2.0 Flash (probability assessment)
- **Database**: PostgreSQL 16 (price history, trades)
- **Dashboard**: Express + vanilla HTML/JS
- **Port**: 3002

## Config
All thresholds are configurable in `src/config/defaults.js`:
- Scanner: volume, liquidity, expiry, price range, category weights
- Analyzer: min edge (10%), min confidence (60%)
- Trader: position sizes, take profit, stop loss, max positions

## Services
```bash
sudo systemctl start poly-asymmetric
sudo systemctl status poly-asymmetric
journalctl -u poly-asymmetric -f
```
