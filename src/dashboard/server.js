/**
 * Dashboard Server v3 — Express server for Poly Asymmetric
 */

import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export async function startDashboard(db, port = 3002) {
  const app = express();

  // Serve static files
  app.use(express.static(join(__dirname, 'public')));

  // API: Dashboard stats
  app.get('/api/stats', async (req, res) => {
    try {
      const stats = await db.getDashboardStats();
      res.json(stats);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: All trades
  app.get('/api/trades', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 100;
      const trades = await db.getAllTrades(limit);
      res.json(trades);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Open trades only
  app.get('/api/trades/open', async (req, res) => {
    try {
      const trades = await db.getOpenTrades();
      res.json(trades);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Opportunities
  app.get('/api/opportunities', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 50;
      const opps = await db.getRecentOpportunities(limit);
      res.json(opps);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Top opportunities by score
  app.get('/api/opportunities/top', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 30;
      const opps = await db.getTopOpportunities(limit);
      res.json(opps);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Analyzed opportunities
  app.get('/api/opportunities/analyzed', async (req, res) => {
    try {
      const minEdge = parseFloat(req.query.minEdge) || 0;
      const opps = await db.getAnalyzedOpportunities(minEdge);
      res.json(opps);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Scans
  app.get('/api/scans', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 20;
      const scans = await db.getRecentScans(limit);
      res.json(scans);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Trade stats
  app.get('/api/trade-stats', async (req, res) => {
    try {
      const stats = await db.getTradeStats();
      res.json(stats);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: NegRisk snapshots
  app.get('/api/negrisk', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 50;
      const snapshots = await db.getNegRiskSnapshots?.(limit) || [];
      res.json(snapshots);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Market history (for charts)
  app.get('/api/market/:marketId/history', async (req, res) => {
    try {
      const hours = parseInt(req.query.hours) || 24;
      const history = await db.getMarketHistory(req.params.marketId, hours);
      res.json(history);
    } catch (err) {
      console.error(`[Dashboard] API error: ${err.message}`); res.status(500).json({ error: "Internal server error" });
    }
  });

  // API: Config (read-only)
  app.get('/api/config', (req, res) => {
    res.json({
      paperTrading: true,
      paperCapital: 10000,
      maxPositionArbPct: 0.05,
      maxPositionPredictPct: 0.03,
      maxTotalExposurePct: 0.50,
      maxCategoryExposurePct: 0.15,
      maxOpenPositions: 25,
      minEdge: 0.12,
      minConfidence: 0.50,
      scanIntervalMs: 300000,
      maxOracleRisk: 0.7,
      maxWashRisk: 0.6,
      maxSlippage: 0.05,
      models: ['Gemini 2.0 Flash', 'Claude Sonnet', 'Kimi K2'],
      streams: ['negrisk_arb', 'black_swan', 'multi_outcome', 'short_low', 'breakout'],
    });
  });

  // Health check
  app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // Fallback to index.html
  app.use((req, res) => {
    res.sendFile(join(__dirname, 'public', 'index.html'));
  });

  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => {
      console.log(`[Dashboard] http://localhost:${port}`);
      resolve(server);
    });
    server.on('error', reject);
  });
}
