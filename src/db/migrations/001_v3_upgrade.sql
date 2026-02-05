-- Poly Asymmetric v3 Database Migration
-- Run: psql -d poly_asymmetric -f 001_v3_upgrade.sql

-- === New columns for opportunities ===
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS oracle_risk_score FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS wash_risk_score FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS news_summary TEXT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS news_severity FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS claude_probability FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS claude_confidence FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS claude_reasoning TEXT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS kimi_probability FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS kimi_confidence FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS kimi_reasoning TEXT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS ensemble_probability FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS overround FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS slippage_estimate FLOAT;
ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS stream_type VARCHAR(30);

-- === New columns for paper_trades ===
ALTER TABLE paper_trades ADD COLUMN IF NOT EXISTS stream_type VARCHAR(30);
ALTER TABLE paper_trades ADD COLUMN IF NOT EXISTS oracle_risk FLOAT;
ALTER TABLE paper_trades ADD COLUMN IF NOT EXISTS wash_risk FLOAT;

-- === New table: brier_scores ===
CREATE TABLE IF NOT EXISTS brier_scores (
    id              SERIAL PRIMARY KEY,
    opportunity_id  INTEGER REFERENCES opportunities(id),
    market_id       VARCHAR(100),
    model_name      VARCHAR(50),          -- 'gemini-flash', 'claude-sonnet', 'kimi-k2', 'ensemble'
    predicted_prob  FLOAT,
    actual_outcome  BOOLEAN,              -- NULL until resolved
    brier_score     FLOAT,                -- (predicted - actual)^2
    resolved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_brier_model ON brier_scores(model_name);
CREATE INDEX IF NOT EXISTS idx_brier_market ON brier_scores(market_id);

-- === New table: news_cache ===
CREATE TABLE IF NOT EXISTS news_cache (
    id          SERIAL PRIMARY KEY,
    event_id    VARCHAR(100),
    keywords    TEXT[],
    articles    JSONB,
    summary     TEXT,
    severity    FLOAT,
    fetched_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_news_event ON news_cache(event_id);
CREATE INDEX IF NOT EXISTS idx_news_time ON news_cache(fetched_at DESC);

-- === New table: negrisk_snapshots ===
CREATE TABLE IF NOT EXISTS negrisk_snapshots (
    id          SERIAL PRIMARY KEY,
    event_id    VARCHAR(100),
    event_title TEXT,
    outcomes    JSONB,           -- [{market_id, yes_price, no_price, depth}]
    sum_yes     FLOAT,
    sum_no      FLOAT,
    overround   FLOAT,
    arb_profit  FLOAT,           -- Net profit after fees
    snapshot_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_negrisk_event ON negrisk_snapshots(event_id);
CREATE INDEX IF NOT EXISTS idx_negrisk_profit ON negrisk_snapshots(arb_profit DESC);

-- Update candidate_type for existing data
UPDATE opportunities SET stream_type = candidate_type WHERE stream_type IS NULL AND candidate_type IS NOT NULL;
UPDATE paper_trades SET stream_type = 'standard' WHERE stream_type IS NULL;

COMMIT;
