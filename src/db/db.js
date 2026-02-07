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
      connectionTimeoutMillis: 5000,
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

    // Add event_id and category columns for concentration risk checks
    await this.pool.query(`
      ALTER TABLE paper_trades ADD COLUMN IF NOT EXISTS event_id TEXT;
      ALTER TABLE paper_trades ADD COLUMN IF NOT EXISTS category TEXT;
      CREATE INDEX IF NOT EXISTS idx_trade_event ON paper_trades (event_id) WHERE status = 'open';
      CREATE INDEX IF NOT EXISTS idx_trade_category ON paper_trades (category) WHERE status = 'open';
    `);

    // Ensure UNIQUE constraint on opportunities.market_id for UPSERT
    await this.pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_opp_market_unique ON opportunities (market_id);
    `);

    // Portfolio state table (single row: high-water mark tracking)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS portfolio_state (
        id              INT PRIMARY KEY DEFAULT 1,
        high_water_mark NUMERIC(14,2) NOT NULL DEFAULT 0,
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT single_row CHECK (id = 1)
      );
      INSERT INTO portfolio_state (id, high_water_mark) VALUES (1, 0) ON CONFLICT DO NOTHING;
    `);

    // Model calibration tracking table
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS model_calibration (
        id              SERIAL PRIMARY KEY,
        model_name      TEXT NOT NULL,
        market_id       TEXT NOT NULL,
        event_id        TEXT,
        predicted_prob   NUMERIC(8,6),
        calibrated_prob  NUMERIC(8,6),
        confidence      NUMERIC(4,3),
        strategy_type   TEXT,
        actual_outcome   NUMERIC(8,6),
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at     TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_cal_model_date ON model_calibration (model_name, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cal_market ON model_calibration (market_id);
      CREATE INDEX IF NOT EXISTS idx_cal_unresolved ON model_calibration (actual_outcome) WHERE actual_outcome IS NULL;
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
    const CHUNK_SIZE = 100;
    for (let i = 0; i < snapshots.length; i += CHUNK_SIZE) {
      const chunk = snapshots.slice(i, i + CHUNK_SIZE);
      const values = [];
      const params = [];
      let idx = 1;
      for (const s of chunk) {
        values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
        params.push(s.marketId, s.eventId, s.yesPrice, s.noPrice, s.volume24h, s.liquidity);
      }
      await this.pool.query(
        `INSERT INTO market_snapshots (market_id, event_id, yes_price, no_price, volume_24h, liquidity)
         VALUES ${values.join(', ')}`,
        params
      );
    }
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

  async pruneOldSnapshots(days = 7) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM market_snapshots WHERE snapshot_at < NOW() - make_interval(days => $1)`,
      [days]
    );
    if (rowCount > 0) {
      console.log(`[DB] Pruned ${rowCount} old snapshots (>${days} days)`);
    }
    return rowCount;
  }

  // === Opportunities ===

  async saveOpportunity(opp) {
    // UPSERT: Update if market_id exists, otherwise insert
    const { rows } = await this.pool.query(
      `INSERT INTO opportunities (scan_run_id, market_id, event_id, event_title, market_question, category,
        yes_price, no_price, volume_24h, liquidity, total_volume, days_to_expiry,
        scanner_score, scanner_signals, scanner_reason, candidate_type, stream_type,
        oracle_risk_score, wash_risk_score, news_summary, news_severity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       ON CONFLICT (market_id) DO UPDATE SET
         yes_price = EXCLUDED.yes_price,
         no_price = EXCLUDED.no_price,
         volume_24h = EXCLUDED.volume_24h,
         liquidity = EXCLUDED.liquidity,
         scanner_score = EXCLUDED.scanner_score,
         scanner_signals = EXCLUDED.scanner_signals,
         news_summary = COALESCE(EXCLUDED.news_summary, opportunities.news_summary),
         news_severity = COALESCE(EXCLUDED.news_severity, opportunities.news_severity),
         updated_at = NOW()
       RETURNING id`,
      [
        opp.scanRunId, opp.marketId, opp.eventId, opp.eventTitle, opp.marketQuestion, opp.category,
        opp.yesPrice, opp.noPrice, opp.volume24h, opp.liquidity, opp.totalVolume, opp.daysToExpiry,
        opp.scannerScore, JSON.stringify(opp.signals || []), opp.scannerReason, 
        opp.candidateType || 'standard', opp.streamType || opp.candidateType || 'standard',
        opp.oracleRiskScore, opp.washRiskScore, opp.newsSummary, opp.newsSeverity
      ]
    );

    // If pre-analyzed Gemini data was provided, save it immediately
    if (opp.geminiAnalysis) {
      await this.updateGeminiAnalysis(rows[0].id, opp.geminiAnalysis);
    }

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

  async updateClaudeAnalysis(oppId, analysis) {
    await this.pool.query(
      `UPDATE opportunities SET 
        claude_probability = $1, claude_confidence = $2, claude_reasoning = $3
       WHERE id = $4`,
      [
        analysis.estimatedProbability || analysis.reversal_plausibility,
        analysis.confidence,
        analysis.reasoning || analysis.reversal_scenario,
        oppId,
      ]
    );
  }

  async updateKimiAnalysis(oppId, analysis) {
    await this.pool.query(
      `UPDATE opportunities SET 
        kimi_probability = $1, kimi_confidence = $2, kimi_reasoning = $3
       WHERE id = $4`,
      [
        analysis.estimatedProbability || analysis.reversal_plausibility,
        analysis.confidence,
        analysis.reasoning || analysis.reversal_scenario,
        oppId,
      ]
    );
  }

  async updateEnsembleAnalysis(oppId, result) {
    // Save all three models' analyses
    if (result.rawResults?.gemini?.analysis) {
      await this.updateGeminiAnalysis(oppId, result.rawResults.gemini.analysis);
    }
    if (result.rawResults?.claude?.analysis) {
      await this.updateClaudeAnalysis(oppId, result.rawResults.claude.analysis);
    }
    if (result.rawResults?.kimi?.analysis) {
      await this.updateKimiAnalysis(oppId, result.rawResults.kimi.analysis);
    }
  }

  async getRecentOpportunities(limit = 50) {
    const { rows } = await this.pool.query(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY market_id
           ORDER BY
             CASE WHEN gemini_reasoning IS NOT NULL THEN 0 ELSE 1 END,
             updated_at DESC NULLS LAST,
             created_at DESC
         ) as rn FROM opportunities
       ) t WHERE rn = 1
       ORDER BY
         CASE WHEN gemini_reasoning IS NOT NULL THEN 0 ELSE 1 END,
         COALESCE(updated_at, created_at) DESC
       LIMIT $1`, [limit]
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
        side, entry_price, quantity, cost, gemini_edge, gemini_confidence,
        stream_type, oracle_risk, wash_risk, event_id, category)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        trade.opportunityId || null, trade.marketId, trade.eventTitle, trade.marketQuestion,
        trade.side, trade.entryPrice, trade.quantity, trade.cost,
        trade.geminiEdge, trade.geminiConfidence,
        trade.streamType || 'standard', trade.oracleRisk, trade.washRisk,
        trade.eventId || null, trade.category || null
      ]
    );
    return rows[0].id;
  }

  // === NegRisk Snapshots ===

  async saveNegRiskSnapshot(arb) {
    await this.pool.query(
      `INSERT INTO negrisk_snapshots (event_id, event_title, outcomes, sum_yes, sum_no, overround, arb_profit)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        arb.eventId, arb.eventTitle, JSON.stringify(arb.outcomes),
        arb.sumYes, arb.sumNo, arb.overround, arb.arbProfit
      ]
    );
  }

  async getNegRiskSnapshots(limit = 50) {
    const { rows } = await this.pool.query(
      `SELECT * FROM negrisk_snapshots ORDER BY snapshot_at DESC LIMIT $1`, [limit]
    );
    return rows;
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

  async getOpenTradeByMarket(marketId) {
    const { rows } = await this.pool.query(
      `SELECT * FROM paper_trades WHERE market_id = $1 AND status = 'open' LIMIT 1`,
      [marketId]
    );
    return rows[0] || null;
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
        COALESCE(SUM(cost) FILTER (WHERE status = 'open'), 0) as open_exposure,
        COALESCE(SUM(unrealized_pnl) FILTER (WHERE status = 'open'), 0) as unrealized_pnl
      FROM paper_trades
    `);
    return rows[0];
  }

  // === Risk Control Queries ===

  /**
   * Get total exposure of all open positions
   */
  async getTotalOpenExposure() {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(cost), 0) as total FROM paper_trades WHERE status = 'open'`
    );
    return Number(rows[0].total);
  }

  /**
   * Get exposure by strategy/stream type
   */
  async getStrategyExposure(streamType) {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(cost), 0) as total FROM paper_trades WHERE status = 'open' AND stream_type = $1`,
      [streamType]
    );
    return Number(rows[0].total);
  }

  /**
   * Get count of open positions
   */
  async getOpenPositionCount() {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*) as count FROM paper_trades WHERE status = 'open'`
    );
    return Number(rows[0].count);
  }

  /**
   * Get count of open positions by stream type
   */
  async getStreamPositionCount(streamType) {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*) as count FROM paper_trades WHERE status = 'open' AND stream_type = $1`,
      [streamType]
    );
    return Number(rows[0].count);
  }

  /**
   * Check if we have an open position on this market
   */
  async hasOpenPosition(marketId) {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*) as count FROM paper_trades WHERE status = 'open' AND market_id = $1`,
      [marketId]
    );
    return Number(rows[0].count) > 0;
  }

  /**
   * Get recent closed trades for cooldown check
   */
  async getRecentClosedTrades(marketId, hoursAgo = 4) {
    const { rows } = await this.pool.query(
      `SELECT * FROM paper_trades 
       WHERE market_id = $1 AND status = 'closed' 
       AND closed_at > NOW() - make_interval(hours => $2)
       ORDER BY closed_at DESC LIMIT 1`,
      [marketId, hoursAgo]
    );
    return rows[0] || null;
  }

  /**
   * Get recent consecutive losses for tilt detection
   */
  async getRecentLossStreak() {
    const { rows } = await this.pool.query(
      `SELECT pnl FROM paper_trades 
       WHERE status = 'closed' 
       ORDER BY closed_at DESC LIMIT 5`
    );
    let streak = 0;
    for (const row of rows) {
      if (Number(row.pnl) < 0) streak++;
      else break;
    }
    return streak;
  }

  /**
   * Get last trade time for tilt cooldown
   */
  async getLastTradeTime() {
    const { rows } = await this.pool.query(
      `SELECT closed_at FROM paper_trades 
       WHERE status = 'closed' 
       ORDER BY closed_at DESC LIMIT 1`
    );
    return rows[0]?.closed_at || null;
  }

  /**
   * Get all risk metrics in one query (N+1 optimization)
   */
  async getRiskMetrics(marketId, streamType, cooldownHours = 4, eventId = null, category = null) {
    const { rows } = await this.pool.query(`
      WITH open_trades AS (
        SELECT * FROM paper_trades WHERE status = 'open'
      ),
      closed_recent AS (
        SELECT * FROM paper_trades
        WHERE status = 'closed'
        ORDER BY closed_at DESC LIMIT 5
      ),
      daily_closed AS (
        SELECT * FROM paper_trades
        WHERE status = 'closed' AND closed_at > NOW() - INTERVAL '24 hours'
      )
      SELECT
        (SELECT COALESCE(SUM(cost), 0) FROM open_trades) as total_exposure,
        (SELECT COALESCE(SUM(cost), 0) FROM open_trades WHERE stream_type = $1) as strategy_exposure,
        (SELECT COUNT(*) FROM open_trades) as position_count,
        (SELECT COUNT(*) FROM open_trades WHERE stream_type = $1) as stream_position_count,
        (SELECT COUNT(*) > 0 FROM open_trades WHERE market_id = $2) as has_position,
        (SELECT COUNT(*) > 0 FROM paper_trades
         WHERE market_id = $2 AND status = 'closed'
         AND closed_at > NOW() - make_interval(hours => $3)) as in_cooldown,
        (SELECT MAX(closed_at) FROM closed_recent) as last_trade_time,
        (SELECT COALESCE(array_agg(pnl ORDER BY closed_at DESC), ARRAY[]::numeric[]) FROM closed_recent) as recent_pnls,
        (SELECT COUNT(*) FROM open_trades WHERE event_id = $4) as event_position_count,
        (SELECT COALESCE(SUM(cost), 0) FROM open_trades WHERE event_id = $4) as event_exposure,
        (SELECT COALESCE(SUM(cost), 0) FROM open_trades WHERE category = $5) as category_exposure,
        (SELECT COALESCE(SUM(pnl), 0) FROM daily_closed) as daily_realized_pnl
    `, [streamType, marketId, cooldownHours, eventId, category]);

    const r = rows[0];
    let lossStreak = 0;
    const pnls = r.recent_pnls || [];
    for (const pnl of pnls) {
      if (Number(pnl) < 0) lossStreak++;
      else break;
    }

    return {
      totalExposure: Number(r.total_exposure),
      strategyExposure: Number(r.strategy_exposure),
      positionCount: Number(r.position_count),
      streamPositionCount: Number(r.stream_position_count),
      hasPosition: r.has_position,
      inCooldown: r.in_cooldown,
      lastTradeTime: r.last_trade_time,
      lossStreak,
      eventPositionCount: Number(r.event_position_count),
      eventExposure: Number(r.event_exposure),
      categoryExposure: Number(r.category_exposure),
      dailyRealizedPnl: Number(r.daily_realized_pnl),
    };
  }

  /**
   * Update trade with current price and unrealized P&L
   */
  async updateTradePrice(tradeId, currentPrice, unrealizedPnl) {
    await this.pool.query(
      `UPDATE paper_trades 
       SET current_price = $1, unrealized_pnl = $2, price_updated_at = NOW()
       WHERE id = $3`,
      [currentPrice, unrealizedPnl, tradeId]
    );
  }

  async batchUpdateTradePrices(updates) {
    if (!updates || updates.length === 0) return;
    const ids = [];
    const prices = [];
    const pnls = [];
    for (const u of updates) {
      ids.push(u.tradeId);
      prices.push(u.currentPrice);
      pnls.push(u.unrealizedPnl);
    }
    await this.pool.query(
      `UPDATE paper_trades AS t SET
         current_price = v.price,
         unrealized_pnl = v.pnl,
         price_updated_at = NOW()
       FROM (SELECT unnest($1::int[]) AS id, unnest($2::numeric[]) AS price, unnest($3::numeric[]) AS pnl) AS v
       WHERE t.id = v.id`,
      [ids, prices, pnls]
    );
  }

  /**
   * Get daily realized P&L (for circuit breaker)
   */
  async getDailyRealizedPnl() {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(pnl), 0) as total FROM paper_trades
       WHERE status = 'closed' AND closed_at > NOW() - INTERVAL '24 hours'`
    );
    return Number(rows[0].total);
  }

  /**
   * Get total unrealized P&L
   */
  async getTotalUnrealizedPnl() {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(unrealized_pnl), 0) as total FROM paper_trades WHERE status = 'open'`
    );
    return Number(rows[0].total);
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

  /**
   * Log a model prediction for calibration tracking
   */
  async logCalibration(modelName, marketId, eventId, predictedProb, calibratedProb, confidence, strategyType) {
    try {
      await this.pool.query(
        `INSERT INTO model_calibration (model_name, market_id, event_id, predicted_prob, calibrated_prob, confidence, strategy_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT DO NOTHING`,
        [modelName, marketId, eventId, predictedProb, calibratedProb, confidence, strategyType]
      );
    } catch (err) {
      console.error(`[DB] Calibration log error: ${err.message}`);
    }
  }

  /**
   * Update calibration entry with actual outcome
   */
  async updateCalibrationOutcome(marketId, actualOutcome) {
    const { rowCount } = await this.pool.query(
      `UPDATE model_calibration SET actual_outcome = $1, resolved_at = NOW()
       WHERE market_id = $2 AND actual_outcome IS NULL`,
      [actualOutcome, marketId]
    );
    return rowCount;
  }

  /**
   * Get calibration stats for a model+strategy over N days
   */
  async getCalibrationStats(modelName, strategyType = null, days = 30) {
    const whereClause = strategyType
      ? 'WHERE model_name = $1 AND strategy_type = $3 AND actual_outcome IS NOT NULL AND created_at > NOW() - make_interval(days => $2)'
      : 'WHERE model_name = $1 AND actual_outcome IS NOT NULL AND created_at > NOW() - make_interval(days => $2)';
    const params = strategyType ? [modelName, days, strategyType] : [modelName, days];

    const { rows } = await this.pool.query(`
      SELECT
        COUNT(*) as total_predictions,
        AVG(ABS(predicted_prob - actual_outcome)) as avg_error,
        AVG(ABS(calibrated_prob - actual_outcome)) as avg_calibrated_error,
        AVG(confidence) as avg_confidence,
        CORR(predicted_prob, actual_outcome) as correlation
      FROM model_calibration
      ${whereClause}
    `, params);

    return rows[0];
  }

  // === NAV and High-Water Mark ===

  /**
   * Calculate net asset value from initial capital + realized + unrealized PnL
   */
  async getNetAssetValue(initialCapital) {
    const { rows } = await this.pool.query(`
      SELECT
        COALESCE(SUM(pnl) FILTER (WHERE status = 'closed'), 0) as realized_pnl,
        COALESCE(SUM(unrealized_pnl) FILTER (WHERE status = 'open'), 0) as unrealized_pnl
      FROM paper_trades
    `);
    const realizedPnl = Number(rows[0].realized_pnl);
    const unrealizedPnl = Number(rows[0].unrealized_pnl);
    const nav = initialCapital + realizedPnl + unrealizedPnl;

    // Also fetch current high-water mark
    const hwm = await this.getHighWaterMark();

    return { nav, realizedPnl, unrealizedPnl, highWaterMark: hwm };
  }

  /**
   * Get current high-water mark
   */
  async getHighWaterMark() {
    const { rows } = await this.pool.query(
      'SELECT high_water_mark FROM portfolio_state WHERE id = 1'
    );
    return rows.length > 0 ? Number(rows[0].high_water_mark) : 0;
  }

  /**
   * Update high-water mark if current NAV exceeds it
   */
  async updateHighWaterMark(nav) {
    const { rows } = await this.pool.query(
      `UPDATE portfolio_state SET high_water_mark = $1, updated_at = NOW()
       WHERE id = 1 AND high_water_mark < $1
       RETURNING high_water_mark`,
      [nav]
    );
    return rows.length > 0; // true if updated
  }

  async close() {
    await this.pool.end();
  }
}
