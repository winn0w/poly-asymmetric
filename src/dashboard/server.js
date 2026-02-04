/**
 * Dashboard Server — Express + static HTML (port 3002)
 */

import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function startDashboard(db, port = 3002) {
  const app = express();
  app.use(express.static(join(__dirname, 'public')));

  app.get('/api/stats', async (req, res) => {
    try {
      const dashStats = await db.getDashboardStats();
      const tradeStats = dashStats.trades;
      res.json({
        totalScans: dashStats.totalScans,
        lastScan: dashStats.lastScan,
        totalOpportunities: dashStats.totalOpportunities || 0,
        analyzedOpportunities: dashStats.analyzedOpportunities || 0,
        openTrades: Number(tradeStats.open_trades),
        closedTrades: Number(tradeStats.closed_trades),
        totalPnl: Number(tradeStats.total_pnl),
        avgReturn: Number(tradeStats.avg_roi),
        winRate: Number(tradeStats.closed_trades) > 0
          ? Number(tradeStats.winning_trades) / Number(tradeStats.closed_trades) : 0,
        totalExposure: Number(tradeStats.open_exposure),
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/opportunities', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 50;
      const sort = req.query.sort;
      const data = sort === 'score'
        ? await db.getTopOpportunities(limit)
        : await db.getRecentOpportunities(limit);
      res.json(data);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/trades', async (req, res) => {
    try { res.json(await db.getAllTrades(parseInt(req.query.limit) || 100)); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/trades/open', async (req, res) => {
    try { res.json(await db.getOpenTrades()); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/scans', async (req, res) => {
    try { res.json(await db.getRecentScans(parseInt(req.query.limit) || 20)); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/market/:id/history', async (req, res) => {
    try { res.json(await db.getMarketHistory(req.params.id, parseInt(req.query.hours) || 48)); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  return new Promise(resolve => {
    const server = app.listen(port, () => {
      console.log(`[Dashboard] http://localhost:${port}`);
      resolve(server);
    });
  });
}
