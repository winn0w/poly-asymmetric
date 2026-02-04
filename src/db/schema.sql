-- Poly Asymmetric — Database Schema

-- Scan run metadata
CREATE TABLE IF NOT EXISTS scan_runs (
  id SERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  events_scanned INT DEFAULT 0,
  markets_scanned INT DEFAULT 0,
  candidates_found INT DEFAULT 0,
  elapsed_ms INT,
  config JSONB
);

-- Market price snapshots (for velocity/acceleration tracking)
CREATE TABLE IF NOT EXISTS market_snapshots (
  id SERIAL PRIMARY KEY,
  market_id VARCHAR(20) NOT NULL,
  event_id VARCHAR(20),
  snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  yes_price NUMERIC(10,6),
  no_price NUMERIC(10,6),
  volume_24h NUMERIC(18,2),
  liquidity NUMERIC(18,2),
  total_volume NUMERIC(18,2)
);
CREATE INDEX IF NOT EXISTS idx_snapshots_market_time ON market_snapshots(market_id, snapshot_at DESC);

-- Discovered opportunities
CREATE TABLE IF NOT EXISTS opportunities (
  id SERIAL PRIMARY KEY,
  scan_run_id INT REFERENCES scan_runs(id),
  market_id VARCHAR(20) NOT NULL,
  event_id VARCHAR(20),
  event_title TEXT,
  market_question TEXT,
  category VARCHAR(30),
  
  -- Pricing
  yes_price NUMERIC(10,6),
  no_price NUMERIC(10,6),
  
  -- Market dynamics
  volume_24h NUMERIC(18,2),
  liquidity NUMERIC(18,2),
  total_volume NUMERIC(18,2),
  days_to_expiry INT,
  
  -- Scanner analysis
  scanner_score NUMERIC(8,2),
  scanner_signals JSONB,
  scanner_reason TEXT,
  
  -- Gemini analysis
  gemini_probability NUMERIC(8,6),
  gemini_confidence NUMERIC(4,3),
  gemini_reasoning TEXT,
  gemini_recommendation VARCHAR(20),
  gemini_catalysts JSONB,
  gemini_edge NUMERIC(8,6),
  gemini_analyzed_at TIMESTAMPTZ,
  
  -- Status
  status VARCHAR(20) DEFAULT 'pending', -- pending, analyzed, traded, expired, dismissed
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_opportunities_status ON opportunities(status, scanner_score DESC);
CREATE INDEX IF NOT EXISTS idx_opportunities_market ON opportunities(market_id, created_at DESC);

-- Paper trades
CREATE TABLE IF NOT EXISTS paper_trades (
  id SERIAL PRIMARY KEY,
  opportunity_id INT REFERENCES opportunities(id),
  market_id VARCHAR(20) NOT NULL,
  event_title TEXT,
  market_question TEXT,
  
  -- Trade details
  side VARCHAR(10) NOT NULL, -- buy_yes, buy_no
  entry_price NUMERIC(10,6) NOT NULL,
  quantity NUMERIC(18,6) NOT NULL, -- number of shares
  cost NUMERIC(18,2) NOT NULL, -- total cost
  
  -- Exit
  exit_price NUMERIC(10,6),
  exit_revenue NUMERIC(18,2),
  exit_reason VARCHAR(30), -- take_profit, stop_loss, time_limit, manual, resolved
  
  -- P&L
  pnl NUMERIC(18,2),
  roi NUMERIC(10,4), -- return on investment as decimal
  
  -- Gemini context
  gemini_edge NUMERIC(8,6),
  gemini_confidence NUMERIC(4,3),
  
  -- Timestamps
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  status VARCHAR(20) DEFAULT 'open' -- open, closed, expired
);
CREATE INDEX IF NOT EXISTS idx_trades_status ON paper_trades(status, opened_at DESC);

-- Price alerts (for dashboard notifications)
CREATE TABLE IF NOT EXISTS price_alerts (
  id SERIAL PRIMARY KEY,
  market_id VARCHAR(20) NOT NULL,
  alert_type VARCHAR(30) NOT NULL, -- velocity_spike, new_extreme, target_hit
  message TEXT,
  data JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged BOOLEAN DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_alerts_ack ON price_alerts(acknowledged, created_at DESC);
