#!/usr/bin/env node
/**
 * Poly Asymmetric — Main Orchestrator
 *
 * Pipeline: Scanner → Gemini Analyzer → Paper Trader → Dashboard
 */

import 'dotenv/config';
import { loadConfig } from './config/defaults.js';
import { MarketScanner } from './scanner/market-scanner.js';
import { GeminiAnalyzer } from './analyzer/gemini-analyzer.js';
import { Database } from './db/db.js';
import { startDashboard } from './dashboard/server.js';

const config = loadConfig();

async function main() {
  console.log('=== Poly Asymmetric — Starting ===');
  console.log(`Mode: ${config.executor.paperTrading ? '📝 PAPER TRADING' : '⚠️ LIVE TRADING'}`);
  console.log(`Scanner: every ${config.scanner.fullScanIntervalMs / 1000}s`);
  console.log(`Analyzer: minEdge=${config.analyzer.minEdge}, minConfidence=${config.analyzer.minConfidence}`);
  console.log();

  // Initialize
  const db = new Database(config.db);
  await db.initialize();
  const scanner = new MarketScanner(config);
  const analyzer = new GeminiAnalyzer(config);

  // Dashboard
  const dashPort = Number(process.env.DASHBOARD_PORT) || 3002;
  await startDashboard(db, dashPort);

  let scanCount = 0;
  let isScanning = false;

  async function runScanCycle() {
    if (isScanning) { console.log('[Skip] Previous scan still running'); return; }
    isScanning = true;
    scanCount++;
    const runId = await db.startScanRun(config.scanner);
    const t0 = Date.now();
    console.log(`\n=== Scan #${scanCount} — ${new Date().toISOString()} ===`);

    try {
      // 1. Scan
      const candidates = await scanner.scan();

      // 2. Save snapshots (top 100)
      const snaps = candidates.slice(0, 100).map(c => ({
        marketId: c.marketId,
        eventId: c.eventId,
        yesPrice: c.currentOdds?.yes ?? Object.values(c.currentOdds)[0] ?? 0,
        noPrice: c.currentOdds?.no ?? Object.values(c.currentOdds)[1] ?? 0,
        volume24h: c.marketDynamics.volume24hr,
        liquidity: c.marketDynamics.liquidity,
      }));
      if (snaps.length) await db.saveSnapshots(snaps);

      // 3. Save top 20 as opportunities
      const top20 = candidates.slice(0, 20);
      const savedOpps = [];
      for (const c of top20) {
        const daysToExpiry = c.endDate
          ? Math.max(0, Math.round((new Date(c.endDate).getTime() - Date.now()) / 86400000))
          : null;
        const oppId = await db.saveOpportunity({
          scanRunId: runId,
          marketId: c.marketId, eventId: c.eventId,
          eventTitle: c.eventTitle, marketQuestion: c.marketQuestion,
          category: c.category,
          yesPrice: c.currentOdds?.yes ?? Object.values(c.currentOdds)[0] ?? 0,
          noPrice: c.currentOdds?.no ?? Object.values(c.currentOdds)[1] ?? 0,
          volume24h: c.marketDynamics.volume24hr,
          liquidity: c.marketDynamics.liquidity,
          totalVolume: c.marketDynamics.totalVolume,
          daysToExpiry,
          scannerScore: c.opportunityScore,
          signals: c.signals,
          scannerReason: c.signals.map(s => s.description).join('; '),
        });
        savedOpps.push({ ...c, dbId: oppId });
      }

      // 4. Gemini analysis (top 10)
      const toAnalyze = candidates.slice(0, 10);
      console.log(`[Gemini] Analyzing ${toAnalyze.length} candidates...`);
      const analyzed = await analyzer.analyzeBatch(toAnalyze);

      // Save Gemini results
      for (const r of analyzed) {
        if (!r?.analysis) continue;
        const match = savedOpps.find(o => o.marketId === r.candidate.marketId);
        if (match) {
          await db.updateGeminiAnalysis(match.dbId, r.analysis);
        }
      }

      const tradeable = analyzed.filter(a => a?.tradeable);
      console.log(`[Gemini] ${analyzed.length} analyzed, ${tradeable.length} tradeable`);

      // 5. Paper trades
      const openTrades = await db.getOpenTrades();
      const openMktIds = new Set(openTrades.map(t => t.market_id));
      let newCount = 0;

      for (const opp of tradeable) {
        const c = opp.candidate;
        const a = opp.analysis;
        console.log(`[Trade] Evaluating: ${c.marketQuestion?.slice(0,50)} | edge=${a.edge} conf=${a.confidence} rec=${a.recommendation}`);
        if (openMktIds.has(c.marketId)) { console.log('[Trade] Skip: already open'); continue; }
        if (openTrades.length + newCount >= config.executor.maxPositionsOpen) { console.log('[Trade] Skip: max positions'); break; }

        // Position sizing
        const absEdge = Math.abs(a.edge);
        const conf = a.confidence || 0;
        let sizePct = 0;
        if (absEdge >= 0.30 && conf >= 0.8) sizePct = 1.0;
        else if (absEdge >= 0.20 && conf >= 0.7) sizePct = 0.70;
        else if (absEdge >= 0.15 && conf >= 0.6) sizePct = 0.50;
        else if (absEdge >= 0.10 && conf >= 0.5) sizePct = 0.30;
        if (!sizePct) { console.log(`[Trade] Skip: no size tier matched (absEdge=${absEdge.toFixed(3)} conf=${conf.toFixed(3)})`); continue; }

        const side = a.recommendation;
        const ep = side === 'buy_yes'
          ? (c.currentOdds?.yes ?? 0) : (c.currentOdds?.no ?? 0);
        if (ep <= 0 || ep >= 1) continue;

        const cost = config.executor.maxPositionPerMarket * sizePct;
        const qty = cost / ep;

        await db.openTrade({
          opportunityId: null, marketId: c.marketId,
          eventTitle: c.eventTitle, marketQuestion: c.marketQuestion,
          side, entryPrice: ep, quantity: qty, cost,
          geminiEdge: a.edge, geminiConfidence: a.confidence,
        });
        newCount++;
        console.log(`[Trade] ✅ ${side} ${c.marketQuestion.slice(0, 50)} @ ${(ep*100).toFixed(2)}¢ | edge ${(a.edge*100).toFixed(1)}% | $${cost.toFixed(0)}`);
      }

      // 6. Check exits
      const pxMap = {};
      for (const c of candidates) {
        pxMap[c.marketId] = {
          yes: c.currentOdds?.yes ?? 0,
          no: c.currentOdds?.no ?? 0,
        };
      }
      let exitCount = 0;
      for (const t of openTrades) {
        const px = pxMap[t.market_id];
        if (!px) continue;
        const cur = t.side === 'buy_yes' ? px.yes : px.no;
        const ep = Number(t.entry_price);
        const qty = Number(t.quantity);
        const cost = Number(t.cost);

        let reason = null;
        if (cur >= ep * config.executor.takeProfitMultiple) reason = 'take_profit';
        else if (cur <= ep * (1 - config.executor.stopLossPercent)) reason = 'stop_loss';
        else if (t.opened_at && (Date.now() - new Date(t.opened_at).getTime()) > config.executor.maxHoldingDays * 86400000) reason = 'time_limit';
        
        if (reason) {
          const rev = cur * qty;
          const pnl = rev - cost;
          await db.closeTrade(t.id, {
            exitPrice: cur, revenue: rev, reason, pnl, roi: cost > 0 ? pnl/cost : 0,
          });
          exitCount++;
          console.log(`[Trade] ${pnl >= 0 ? '💰' : '🛑'} ${reason}: ${t.market_question?.slice(0,40)} | P&L $${pnl.toFixed(2)}`);
        }
      }

      const elapsed = Date.now() - t0;
      await db.completeScanRun(runId, {
        events: candidates.length, markets: candidates.length,
        candidates: savedOpps.length, elapsedMs: elapsed,
      });

      const stats = await db.getTradeStats();
      console.log(`[Done] ${elapsed}ms | ${savedOpps.length} opps | +${newCount} -${exitCount} trades | P&L $${Number(stats.total_pnl).toFixed(2)}`);

    } catch (err) {
      console.error('[Error]', err);
      await db.failScanRun(runId, err.message);
    } finally {
      isScanning = false;
    }
  }

  await runScanCycle();
  const interval = setInterval(runScanCycle, config.scanner.fullScanIntervalMs);
  setInterval(() => scanner.pruneHistory(), 3600000);

  console.log(`\n[Running] Next scan in ${config.scanner.fullScanIntervalMs/1000}s | Dashboard: http://localhost:${dashPort}`);

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      console.log(`\n[${sig}] Shutting down...`);
      clearInterval(interval);
      await db.close();
      process.exit(0);
    });
  }
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
