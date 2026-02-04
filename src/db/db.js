/**
 * Database module — PostgreSQL connection and queries
 */

import pg from 'pg';

export class Database {
  constructor(config) {
    this.pool = new pg.Pool({
      host: config.host || 'localhost',
      port: config.port || 5432,
      user: config.user || 'postgres',
      password: config.password || 'postgres',
      database: config.database || 'poly_asymmetric',
      max: 10,
      idleTimeoutMillis: 30000,
    });
    this.pool.on('error', (err) => console.error('[DB] Pool error:', err.message));
  }

  async initialize() {
    // Create tables
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS scan_runs (
        id            SERIAL PRIMARY KEY,
        started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at   TIMESTAMPTZ,
        events_scanned  INT DEFAULT 0,
        markets_scanned INT DEFAULT 0,
        candidates_found INT DEFAULT 0,
        duration_ms   INT,
        status        TEXT DEFAULT 'running',
        error_message TEXT,
        config        JSONB
      );

      CREATE TABLE IF NOT EXISTS market_snapshots (
        id            SERIAL PRIMARY KEY,
        market_id     TEXT NOT NULL,
        event_id      TEXT,
        yes_price     NUMERIC(8,6) NOT NULL,
        no_price      NUMERIC(8,6),
        volume_24h    NUMERIC(16,2),
        liquidity     NUMERIC(16,2),
        total_volume  NUMERIC(16,2),
        snapshot_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS opportunities (
        id               SERIAL PRIMARY KEY,
        scan_run_id      INT,
        market_id        TEXT NOT NULL,
        event_id         TEXT,
        event_title      TEXT,
        market_question  TEXT,
        category         TEXT,
        yes_price        NUMERIC(8,6),
        no_price         NUMERIC(8,6),
        volume_24h       NUMERIC(16,2),
        liquidity        NUMERIC(16,2),
        total_volume     NUMERIC(16,2),
        days_to_expiry   INT,
        scanner_score    NUMERIC(8,2),
        scanner_signals  JSONB,
        scanner_reason   TEXT,
        gemini_probability NUMERIC(8,6),
        gemini_confidence  NUMERIC(4,3),
        gemini_reasoning   TEXT,
        gemini_recommendation TEXT,
        gemini_catalysts   JSONB,
        gemini_edge        NUMERIC(8,6),
        gemini_analyzed_at TIMESTAMPTZ,
        status           TEXT DEFAULT 'pending',
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS paper_trades (
        id              SERIAL PRIMARY KEY,
        opportunity_id  INT,
        market_id       TEXT NOT NULL,
        event_title     TEXT,
        market_question TEXT,
        side            TEXT NOT NULL,
        entry_price     NUMERIC(8,6) NOT NULL,
        quantity        NUMERIC(16,4),
        cost            NUMERIC(12,2) NOT NULL,
        gemini_edge     NUMERIC(8,6),
        gemini_confidence NUMERIC(4,3),
        exit_price      NUMERIC(8,6),
        exit_revenue    NUMERIC(12,2),
        exit_reason     TEXT,
        pnl             NUMERIC(12,2),
        roi             NUMERIC(8,4),
        opened_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        closed_at       TIMESTAMPTZ,
        status          TEXT DEFAULT 'open'
      );
    `);

    // Create indexes
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_snap_market ON market_snapshots (market_id, snapshot_at DESC);
      CREATE INDEX IF NOT EXISTS idx_snap_time ON market_snapshots (snapshot_at DESC);
      CREATE INDEX IF NOT EXISTS idx_opp_score ON opportunities (scanner_score DESC);
      CREATE INDEX IF NOT EXISTS idx_opp_status ON opportunities (status);
      CREATE INDEX IF NOT EXISTS idx_opp_created ON opportunities (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_trade_status ON paper_trades (status);
      CREATE INDEX IF NOT EXISTS idx_trade_market ON paper_trades (market_id);
    `);

    console.log('[DB] Tables and indexes ready');
  }

  // === Scan Runs ===

  async startScanRun(config) {
    const { rows } = await this.pool.query(
      'INSERT INTO scan_runs (config) VALUES ($1) RETURNING id',
      [JSON.stringify(config || {})]
    );
    return rows[0].id;
  }

  async completeScanRun(id, stats) {
    await this.pool.query(
      `UPDATE scan_runs SET finished_at = NOW(), events_scanned = $1, markets_scanned = $2, 
       candidates_found = $3, duration_ms = $4, status = 'completed' WHERE id = $5`,
      [stats.events || 0, stats.markets || 0, stats.candidates || 0, stats.elapsedMs || 0, id]
    );
  }

  async failScanRun(id, errorMsg) {
    await this.pool.query(
      `UPDATE scan_runs SET finished_at = NOW(), status = 'failed', error_message = $1 WHERE id = $2`,
      [errorMsg, id]
    );
  }

  // === Market Snapshots ===

  async saveSnapshots(snapshots) {
    if (snapshots.length === 0) return;
    // Batch insert
    const values = [];
    const params = [];
    let idx = 1;
    for (const s of snapshots) {
      values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
      params.push(s.marketId, s.eventId, s.yesPrice, s.noPrice, s.volume24h, s.liquidity);
    }
    await this.pool.query(
      `INSERT INTO market_snapshots (market_id, event_id, yes_price, no_price, volume_24h, liquidity)
       VALUES ${values.join(', ')}`,
      params
    );
  }

  async getMarketHistory(marketId, hours = 24) {
    const { rows } = await this.pool.query(
      `SELECT snapshot_at, yes_price, no_price, volume_24h, liquidity 
       FROM market_snapshots WHERE market_id = $1 AND snapshot_at > NOW() - make_interval(hours => $2)
       ORDER BY snapshot_at ASC`,
      [marketId, hours]
    );
    return rows;
  }

  // === Opportunities ===

  async saveOpportunity(opp) {
    const { rows } = await this.pool.query(
      `INSERT INTO opportunities (scan_run_id, market_id, event_id, event_title, market_question, category,
        yes_price, no_price, volume_24h, liquidity, total_volume, days_to_expiry,
        scanner_score, scanner_signals, scanner_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        opp.scanRunId, opp.marketId, opp.eventId, opp.eventTitle, opp.marketQuestion, opp.category,
        opp.yesPrice, opp.noPrice, opp.volume24h, opp.liquidity, opp.totalVolume, opp.daysToExpiry,
        opp.scannerScore, JSON.stringify(opp.signals), opp.scannerReason
      ]
    );
    return rows[0].id;
  }

  async updateGeminiAnalysis(oppId, analysis) {
    await this.pool.query(
      `UPDATE opportunities SET 
        gemini_probability = $1, gemini_confidence = $2, gemini_reasoning = $3,
        gemini_recommendation = $4, gemini_catalysts = $5, gemini_edge = $6,
        gemini_key_factors = $8, gemini_base_rate = $9, gemini_info_gap = $10,
        gemini_volatility = $11,
        gemini_analyzed_at = NOW(), status = 'analyzed'
       WHERE id = $7`,
      [
        analysis.estimatedProbability, analysis.confidence, analysis.reasoning,
        analysis.recommendation, JSON.stringify(analysis.catalysts || []),
        analysis.edge, oppId,
        JSON.stringify(analysis.key_factors || []),
        analysis.base_rate || null,
        analysis.information_gap || null,
        analysis.volatility_potential || null,
      ]
    );
  }

  async getRecentOpportunities(limit = 50) {
    const { rows } = await this.pool.query(
      `SELECT * FROM opportunities ORDER BY created_at DESC LIMIT $1`, [limit]
    );
    return rows;
  }

  async getTopOpportunities(limit = 30) {
    const { rows } = await this.pool.query(
      `SELECT * FROM opportunities WHERE created_at > NOW() - INTERVAL '24 hours'
       ORDER BY scanner_score DESC LIMIT $1`, [limit]
    );
    return rows;
  }

  async getAnalyzedOpportunities(minEdge = 0) {
    const { rows } = await this.pool.query(
      `SELECT * FROM opportunities WHERE status = 'analyzed' AND ABS(gemini_edge) >= $1
       ORDER BY ABS(gemini_edge) DESC`, [minEdge]
    );
    return rows;
  }

  // === Paper Trades ===

  async openTrade(trade) {
    const { rows } = await this.pool.query(
      `INSERT INTO paper_trades (opportunity_id, market_id, event_title, market_question,
        side, entry_price, quantity, cost, gemini_edge, gemini_confidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        trade.opportunityId, trade.marketId, trade.eventTitle, trade.marketQuestion,
        trade.side, trade.entryPrice, trade.quantity, trade.cost,
        trade.geminiEdge, trade.geminiConfidence
      ]
    );
    return rows[0].id;
  }

  async closeTrade(tradeId, exit) {
    const { rows } = await this.pool.query(
      `UPDATE paper_trades SET exit_price = $1, exit_revenue = $2, exit_reason = $3,
        pnl = $4, roi = $5, closed_at = NOW(), status = 'closed'
       WHERE id = $6 RETURNING *`,
      [exit.exitPrice, exit.revenue, exit.reason, exit.pnl, exit.roi, tradeId]
    );
    return rows[0];
  }

  async getOpenTrades() {
    const { rows } = await this.pool.query(
      `SELECT * FROM paper_trades WHERE status = 'open' ORDER BY opened_at DESC`
    );
    return rows;
  }

  async getAllTrades(limit = 100) {
    const { rows } = await this.pool.query(
      `SELECT * FROM paper_trades ORDER BY opened_at DESC LIMIT $1`, [limit]
    );
    return rows;
  }

  async getTradeStats() {
    const { rows } = await this.pool.query(`
      SELECT 
        COUNT(*) as total_trades,
        COUNT(*) FILTER (WHERE status = 'open') as open_trades,
        COUNT(*) FILTER (WHERE status = 'closed') as closed_trades,
        COUNT(*) FILTER (WHERE status = 'closed' AND pnl > 0) as winning_trades,
        COUNT(*) FILTER (WHERE status = 'closed' AND pnl <= 0) as losing_trades,
        COALESCE(SUM(pnl) FILTER (WHERE status = 'closed'), 0) as total_pnl,
        COALESCE(AVG(roi) FILTER (WHERE status = 'closed'), 0) as avg_roi,
        COALESCE(SUM(cost) FILTER (WHERE status = 'open'), 0) as open_exposure
      FROM paper_trades
    `);
    return rows[0];
  }

  async getRecentScans(limit = 20) {
    const { rows } = await this.pool.query(
      `SELECT * FROM scan_runs ORDER BY started_at DESC LIMIT $1`, [limit]
    );
    return rows;
  }

  // === Dashboard ===

  async getDashboardStats() {
    const [tradeStats, scans, opps] = await Promise.all([
      this.getTradeStats(),
      this.pool.query('SELECT COUNT(*) as total, MAX(finished_at) as last_scan FROM scan_runs WHERE status=\'completed\''),
      this.pool.query(`SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE status='analyzed') as analyzed FROM opportunities`),
    ]);
    return {
      trades: tradeStats,
      totalScans: Number(scans.rows[0].total),
      lastScan: scans.rows[0].last_scan,
      totalOpportunities: Number(opps.rows[0].total),
      analyzedOpportunities: Number(opps.rows[0].analyzed),
    };
  }

  async close() {
    await this.pool.end();
  }
}
