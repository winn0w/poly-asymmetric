#!/usr/bin/env node
/**
 * Poly Asymmetric v3 — Main Orchestrator
 *
 * Five analysis streams:
 *   0. NegRisk Arbitrage  — Pure math, no LLM (highest priority)
 *   1. Black Swan         — High-certainty reversal with multi-model ensemble
 *   2. Multi-Outcome      — Distribution divergence analysis
 *   3. Short Low          — Sell overpriced low-probability contracts
 *   4. Breakout           — News-driven fundamental shift
 */

import 'dotenv/config';
import { loadConfig } from './config/defaults.js';
import { MarketScanner } from './scanner/market-scanner.js';
import { EnsembleAnalyzer } from './analyzer/ensemble.js';
import { GeminiAnalyzer } from './analyzer/gemini-analyzer.js';
import { NewsEnricher } from './enricher/news-enricher.js';
import { evaluateRisk, shouldReject } from './risk/risk-manager.js';
import { canOpenTrade, calculateEV, calculatePositionSize, shrinkProbability, getRiskStatus, getEffectiveCapital } from './risk/position-control.js';
import { checkExit, checkAllExits, executeExit, EXIT_CONFIG } from './risk/exit-manager.js';
import { updateOpenPositionPrices } from './executor/price-updater.js';
import { Database } from './db/db.js';
import { startDashboard } from './dashboard/server.js';
import { ScanMetrics } from './monitoring/metrics.js';

const config = loadConfig();

async function main() {
  console.log('=== Poly Asymmetric v3 — Starting ===');
  console.log(`Mode: ${config.executor.paperTrading ? '📝 PAPER TRADING' : '⚠️ LIVE TRADING'}`);
  console.log(`Scanner: every ${config.scanner.fullScanIntervalMs / 1000}s`);
  console.log(`Models: Gemini + Claude + Kimi (ensemble)`);
  console.log(`Streams: negrisk_arb + black_swan + multi_outcome + short_low + breakout`);
  console.log();

  const db = new Database(config.db);
  await db.initialize();
  const scanner = new MarketScanner(config);
  const ensemble = new EnsembleAnalyzer(config);
  const gemini = new GeminiAnalyzer(config);
  const news = new NewsEnricher(config);

  console.log(`[News] ${news.isEnabled() ? 'Enabled' : 'Disabled (no API key)'}`);

  const dashPort = Number(process.env.DASHBOARD_PORT) || 3002;
  await startDashboard(db, dashPort);

  let scanCount = 0;
  let isScanning = false;

  /**
   * Safe trade opener - ALWAYS use this instead of db.openTrade directly!
   * Enforces all risk checks before opening any position.
   * 
   * v2: Uses realistic fee model (bid-ask spread, not 5% taker fees)
   *     Includes probability shrinkage and Kelly sizing
   */
  async function safeOpenTrade(trade, metrics = null) {
    const initialCapital = config.executor.paperCapital || 10000;

    // Dynamic NAV-based capital
    const navData = await db.getNetAssetValue(initialCapital);
    const { effectiveCapital } = getEffectiveCapital(
      navData.nav, navData.highWaterMark, initialCapital
    );

    const ourProb = trade.ourProbability || 0.5;
    const marketPrice = trade.entryPrice;

    // Shrink probability toward market to reduce overconfidence
    // Pass side to avoid penalizing high P(NO) for buy_no trades
    const adjustedProb = shrinkProbability(ourProb, marketPrice, undefined, trade.side);

    // Calculate EV with realistic costs (2% bid-ask spread, not 5% taker fees!)
    const evResult = calculateEV(adjustedProb, marketPrice, 0.02);
    trade.ev = evResult.evPct;
    trade.edge = evResult.edge;
    trade.adjustedProbability = adjustedProb;

    // Debug: log EV calculation details
    if (trade.streamType === 'short_low') {
      console.log(`[DEBUG:EV] ourProb=${(ourProb*100).toFixed(1)}% | marketPrice=${(marketPrice*100).toFixed(1)}¢ | adjustedProb=${(adjustedProb*100).toFixed(1)}% | EV=${(evResult.evPct*100).toFixed(1)}%`);
    }

    // Calculate position size with Kelly and tier caps (using dynamic capital)
    const sizing = calculatePositionSize(
      ourProb,           // Original probability
      marketPrice,
      trade.confidence || 0.5,
      effectiveCapital,
      trade.streamType || 'standard',
      trade.side || 'buy_yes'
    );

    if (sizing.size === 0) {
      console.log(`[RISK] ⛔ Position rejected: ${sizing.reason}`);
      if (metrics) metrics.increment('sizing_rejects');
      return null;
    }

    // Use Kelly-based size (may be smaller than requested)
    if (sizing.size < trade.cost) {
      console.log(`[RISK] Sizing adjusted: ${sizing.reason}`);
      trade.cost = sizing.size;
      trade.quantity = trade.cost / trade.entryPrice;
    }

    // Run all risk checks with effective capital
    const riskConfig = {
      ...config,
      executor: { ...config.executor, effectiveCapital },
    };
    const check = await canOpenTrade(trade, db, riskConfig);
    if (!check.allowed) {
      if (metrics) metrics.increment('risk_rejects');
      return null;  // Blocked by risk control
    }

    // All checks passed - open the trade
    return db.openTrade(trade);
  }

  // Print initial risk status
  const initialStatus = await getRiskStatus(db, config);
  console.log(`[RISK] 初始状态: 敞口 $${initialStatus.exposure.toFixed(0)}/${initialStatus.maxExposure.toFixed(0)} (${(initialStatus.exposurePct * 100).toFixed(1)}%) | 持仓 ${initialStatus.positionCount}/${initialStatus.maxPositions}`);
  if (initialStatus.inTiltCooldown) {
    console.log(`[RISK] ⚠️ 连亏冷却中 (${initialStatus.lossStreak}连败)`);
  }

  async function runScanCycle() {
    if (isScanning) { console.log('[Skip] Previous scan still running'); return; }
    isScanning = true;
    scanCount++;
    const runId = await db.startScanRun(config.scanner);
    const t0 = Date.now();
    console.log(`\n=== Scan #${scanCount} — ${new Date().toISOString()} ===`);
    const metrics = new ScanMetrics();

    // Log NAV at scan start and compute effective capital for all streams
    const initialCapital = config.executor.paperCapital || 10000;
    let scanEffectiveCapital = initialCapital; // fallback
    try {
      const navData = await db.getNetAssetValue(initialCapital);
      const { effectiveCapital: ec } = getEffectiveCapital(navData.nav, navData.highWaterMark, initialCapital);
      scanEffectiveCapital = ec;
      const pctChange = ((navData.nav - initialCapital) / initialCapital * 100).toFixed(1);
      const sign = navData.nav >= initialCapital ? '+' : '';
      console.log(`[NAV] $${navData.nav.toLocaleString('en-US', { maximumFractionDigits: 0 })} (initial: $${initialCapital.toLocaleString('en-US')}, ${sign}${pctChange}%) | Effective: $${ec.toFixed(0)}`);
    } catch (e) {
      console.error('[NAV] Error fetching NAV:', e.message);
    }

    try {
      // 1. Scan all five streams
      const scanResult = await scanner.scan();
      const {
        negRiskCandidates,
        candidates: blackSwanCandidates,
        multiOutcomeBundles,
        shortLowCandidates,
        breakoutCandidates,
      } = scanResult;

      // 2. Save price snapshots
      const allMarkets = [
        ...blackSwanCandidates.slice(0, 30),
        ...shortLowCandidates.slice(0, 20),
      ];
      const snaps = allMarkets.map(c => ({
        marketId: c.marketId,
        eventId: c.eventId,
        yesPrice: c.currentOdds?.yes ?? 0,
        noPrice: c.currentOdds?.no ?? 0,
        volume24h: c.marketDynamics?.volume24hr || 0,
        liquidity: c.marketDynamics?.liquidity || 0,
      }));
      if (snaps.length) await db.saveSnapshots(snaps);

      // Pre-compute analysis slices (used by streams 1-4)
      const bsToAnalyze = blackSwanCandidates.slice(0, 8);
      const moToAnalyze = multiOutcomeBundles.slice(0, 5);
      const slToAnalyze = shortLowCandidates.slice(0, 15);
      const breakoutToAnalyze = breakoutCandidates.slice(0, 8);

      // Batch news prefetch: single call covers all streams
      if (news.isEnabled()) {
        const allEvents = new Map();
        for (const c of [...bsToAnalyze, ...moToAnalyze, ...slToAnalyze, ...breakoutToAnalyze]) {
          const eid = c.eventId;
          if (eid && !allEvents.has(eid)) {
            allEvents.set(eid, { eventId: eid, title: c.eventTitle, marketQuestion: c.marketQuestion, category: c.category });
          }
        }
        if (allEvents.size > 0) {
          await news.enrichBatch(Array.from(allEvents.values()));
          console.log(`[News] Prefetched ${allEvents.size} unique events`);
        }
      }

      // Track all opportunities for DB
      const savedOpps = [];
      let newTrades = 0;

      // ==============================
      // Stream 0: NegRisk Arbitrage (no LLM needed)
      // ==============================
      metrics.startTimer('negrisk');
      console.log(`\n[Stream 0: NegRisk] ${negRiskCandidates.length} arbitrage opportunities`);
      
      for (const arb of negRiskCandidates.slice(0, 8)) {
        console.log(`[NegRisk] ${arb.arbType}: ${arb.eventTitle.slice(0, 50)} | profit: ${(arb.arbProfit * 100).toFixed(2)}% | liquidity: $${arb.totalLiquidity}`);

        // Save NegRisk snapshot
        await db.saveNegRiskSnapshot?.(arb);

        // Execute arbitrage trades - NegRisk is RISK-FREE, skip probability shrinkage!
        if (arb.arbProfit >= (config.scanner.negRiskMinOverround || 0.025)) {
          // Position sizing for arbitrage (higher than normal)
          const sizePct = arb.arbProfit >= 0.05 ? 1.0 : arb.arbProfit >= 0.03 ? 0.7 : 0.5;
          const cost = scanEffectiveCapital * (config.executor.maxPositionArbPct || 0.05) * sizePct;

          // Basic risk checks only (no EV/probability checks - arbitrage is guaranteed!)
          const riskStatus = await getRiskStatus(db, config);
          if (riskStatus.exposure + cost > riskStatus.maxExposure) {
            console.log(`[NegRisk] ⛔ Skipped: exposure limit ($${riskStatus.exposure.toFixed(0)} + $${cost} > $${riskStatus.maxExposure})`);
            continue;
          }

          // Check for duplicate position
          const existingTrade = await db.getOpenTradeByMarket(arb.eventId);
          if (existingTrade) {
            console.log(`[NegRisk] ⛔ Skipped: already have position on ${arb.eventTitle.slice(0, 30)}`);
            continue;
          }

          // Direct DB insert - no shrinkProbability or EV checks needed for arbitrage!
          const tradeId = await db.openTrade({
            marketId: arb.eventId,  // NegRisk uses eventId as identifier
            eventId: arb.eventId,
            category: 'negrisk',
            eventTitle: arb.eventTitle,
            marketQuestion: `NegRisk ${arb.arbType}: ${arb.eventTitle}`,
            side: 'buy_yes',
            entryPrice: 1 - arb.arbProfit,  // Effective cost per $1 payout
            quantity: cost / (1 - arb.arbProfit),
            cost,
            geminiEdge: arb.arbProfit,  // Store arb profit as "edge"
            geminiConfidence: 0.99,  // Arbitrage is near-certain
            streamType: 'negrisk_arb',
          });
          if (tradeId) {
            newTrades++;
            console.log(`[Trade] ✅ negrisk/${arb.arbType} ${arb.eventTitle.slice(0, 40)} | profit ${(arb.arbProfit * 100).toFixed(1)}% | $${cost}`);
          }
        }
      }
      metrics.stopTimer('negrisk');

      // ==============================
      // Stream 1: Black Swan (multi-model ensemble)
      // ==============================
      metrics.startTimer('black_swan');
      console.log(`\n[Stream 1: Black Swan] Analyzing ${bsToAnalyze.length} candidates with ensemble...`);

      // Enrich with news
      const bsNews = news.isEnabled() 
        ? await news.enrichBatch(bsToAnalyze.map(c => ({ eventId: c.eventId, title: c.eventTitle, marketQuestion: c.marketQuestion })))
        : {};

      const bsResults = await ensemble.analyzeBlackSwanBatch(bsToAnalyze, 
        Object.fromEntries(Object.entries(bsNews).map(([k, v]) => [k, v?.summary]))
      );

      for (const r of bsResults) {
        if (!r?.analysis) continue;
        
        // Save opportunity with AI analysis
        const oppId = await db.saveOpportunity({
          scanRunId: runId,
          marketId: r.candidate.marketId,
          eventId: r.candidate.eventId,
          eventTitle: r.candidate.eventTitle,
          marketQuestion: r.candidate.marketQuestion,
          category: r.candidate.category,
          yesPrice: r.candidate.currentOdds?.yes ?? 0,
          noPrice: r.candidate.currentOdds?.no ?? 0,
          volume24h: r.candidate.marketDynamics?.volume24hr || 0,
          liquidity: r.candidate.marketDynamics?.liquidity || 0,
          daysToExpiry: r.candidate.daysToExpiry,
          scannerScore: r.candidate.opportunityScore,
          signals: r.candidate.signals,
          scannerReason: r.candidate.signals?.map(s => s.description).join('; '),
          candidateType: 'black_swan',
          streamType: 'black_swan',
          oracleRiskScore: r.candidate.oracleRisk,
          washRiskScore: r.candidate.washRisk,
          newsSummary: bsNews[r.candidate.eventId]?.summary,
          newsSeverity: bsNews[r.candidate.eventId]?.severity,
          // Include AI analysis
          geminiAnalysis: r.analysis ? {
            estimatedProbability: r.analysis.geminiPlausibility || r.analysis.estimatedProbability,
            confidence: r.analysis.confidence,
            reasoning: r.analysis.reasoning || r.analysis.geminiReasoning,
            recommendation: r.tradeable ? 'buy_no' : 'pass',
            edge: r.analysis.edge,
            catalysts: r.analysis.catalysts,
            key_factors: r.analysis.key_factors,
            base_rate: r.analysis.base_rate,
            information_gap: r.analysis.information_gap,
            volatility_potential: r.analysis.volatility_potential,
          } : null,
        });
        
        // Save all three models' analyses
        if (oppId && r.rawResults) {
          await db.updateEnsembleAnalysis(oppId, r);
        }

        // Log calibration data for each model
        if (r.rawResults) {
          for (const [modelKey, modelResult] of Object.entries(r.rawResults)) {
            if (modelResult?.analysis) {
              const modelName = modelResult.model || modelKey;
              const prob = modelResult.analysis.reversal_plausibility || modelResult.analysis.estimatedProbability;
              if (prob != null) {
                await db.logCalibration(modelName, r.candidate.marketId, r.candidate.eventId, prob,
                  r.analysis?.reversal_plausibility || prob, modelResult.analysis.confidence || 0.5, 'black_swan');
              }
            }
          }
        }

        if (r.tradeable) {
          // Risk evaluation
          const risks = evaluateRisk(r, config);
          const rejection = shouldReject(risks, config);
          
          if (rejection.reject) {
            console.log(`[Trade] ⛔ black_swan rejected: ${rejection.reason} (${rejection.value?.toFixed(2)})`);
            continue;
          }

          // Execute trade
          const edge = r.analysis.edge || 0;
          const conf = r.analysis.confidence || 0;
          let sizePct = 0;
          if (Math.abs(edge) >= 0.25 && conf >= 0.6) sizePct = 1.0;
          else if (Math.abs(edge) >= 0.15 && conf >= 0.5) sizePct = 0.6;
          else if (Math.abs(edge) >= 0.12 && conf >= 0.4) sizePct = 0.4;
          
          if (sizePct > 0) {
            const side = 'buy_no';
            const ep = r.candidate.currentOdds?.no ?? 0;
            if (ep > 0 && ep < 1) {
              const cost = scanEffectiveCapital * (config.executor.maxPositionPredictPct || 0.03) * sizePct;
              const qty = cost / ep;

              const tradeId = await safeOpenTrade({
                marketId: r.candidate.marketId,
                eventId: r.candidate.eventId,
                category: r.candidate.category,
                eventTitle: r.candidate.eventTitle,
                marketQuestion: r.candidate.marketQuestion,
                side,
                entryPrice: ep,
                quantity: qty,
                cost,
                ourProbability: r.analysis.geminiPlausibility || 0.5,
                confidence: r.analysis.confidence || 0.5,
                geminiEdge: r.analysis.geminiPlausibility,
                geminiConfidence: r.analysis.confidence,
                streamType: 'black_swan',
                oracleRisk: risks.oracleRisk,
                washRisk: risks.washRisk,
              }, metrics);
              if (tradeId) {
                newTrades++;
                console.log(`[Trade] 🦢 black_swan/buy_no ${r.candidate.marketQuestion.slice(0, 40)} @ ${(ep*100).toFixed(1)}¢ | edge ${(edge*100).toFixed(1)}% | $${cost.toFixed(0)}`);
              }
            }
          }
        }
      }
      metrics.stopTimer('black_swan');

      // ==============================
      // Stream 2: Multi-Outcome
      // ==============================
      metrics.startTimer('multi_outcome');
      console.log(`\n[Stream 2: Multi-Outcome] Analyzing ${moToAnalyze.length} event bundles...`);

      for (const bundle of moToAnalyze) {
        const newsData = news.isEnabled() 
          ? await news.enrichEvent({ eventId: bundle.eventId, title: bundle.eventTitle })
          : null;

        const result = await gemini.analyzeEventBundle(bundle, newsData?.summary);
        if (!result?.analysis) continue;

        const label = result.tradeable ? '🎯' : '⏭';
        console.log(`[Gemini:MO] ${label} ${bundle.eventTitle.substring(0, 45)} | best edge: ${((result.analysis.edge || 0) * 100).toFixed(1)}%`);

        // Save and potentially trade
        if (result.tradeable && result.analysis.targetMarket) {
          const tm = result.analysis.targetMarket;
          await db.saveOpportunity({
            scanRunId: runId,
            marketId: tm.marketId,
            eventId: bundle.eventId,
            eventTitle: bundle.eventTitle,
            marketQuestion: tm.question,
            category: bundle.category,
            yesPrice: tm.yesPrice,
            noPrice: tm.noPrice,
            volume24h: tm.volume24h,
            liquidity: tm.liquidity,
            daysToExpiry: bundle.daysToExpiry,
            scannerScore: bundle.bundleScore,
            signals: [{ type: 'multi_outcome', description: `Best edge in ${bundle.marketCount}-market event` }],
            candidateType: 'multi_outcome',
            streamType: 'multi_outcome',
          });

          // Execute trade for multi-outcome
          const edge = result.analysis.edge || 0;
          const conf = result.analysis.confidence || 0;
          if (edge >= 0.06 && conf >= 0.50) {
            const side = result.analysis.recommendation || 'buy_yes';
            const ep = side === 'buy_yes' ? tm.yesPrice : tm.noPrice;
            if (ep > 0 && ep < 0.8) {
              const sizePct = edge >= 0.15 ? 0.7 : edge >= 0.10 ? 0.5 : 0.3;
              const cost = scanEffectiveCapital * (config.executor.maxPositionPredictPct || 0.03) * sizePct;
              const qty = cost / ep;

              const tradeId = await safeOpenTrade({
                marketId: tm.marketId,
                eventId: bundle.eventId,
                category: bundle.category,
                eventTitle: bundle.eventTitle,
                marketQuestion: tm.question,
                side,
                entryPrice: ep,
                quantity: qty,
                cost,
                ourProbability: result.analysis.estimatedProbability || 0.5,
                confidence: conf,
                geminiEdge: edge,
                streamType: 'multi_outcome',
              }, metrics);
              if (tradeId) {
                newTrades++;
                console.log(`[Trade] 🎯 multi_outcome/${side} ${tm.question?.slice(0, 40)} | edge ${(edge*100).toFixed(1)}% | $${cost.toFixed(0)}`);
              }
            }
          }
        }
      }
      metrics.stopTimer('multi_outcome');

      // ==============================
      // Stream 3: Short Low
      // ==============================
      metrics.startTimer('short_low');
      console.log(`\n[Stream 3: Short Low] Analyzing ${slToAnalyze.length} candidates...`);

      for (const c of slToAnalyze) {
        const newsData = news.isEnabled() 
          ? await news.enrichEvent({ eventId: c.eventId, title: c.eventTitle, marketQuestion: c.marketQuestion })
          : null;

        const result = await gemini.analyzeShortLow(c, newsData?.summary);
        if (!result?.analysis) continue;

        if (result.tradeable && !result.analysis.has_catalyst) {
          const risks = evaluateRisk({ candidate: c, analysis: result.analysis }, config);
          const rejection = shouldReject(risks, config);
          
          if (rejection.reject) continue;

          // Short = buy NO
          const side = 'buy_no';
          const ep = c.currentOdds?.no ?? (1 - (c.currentOdds?.yes ?? 0));
          const overpricing = result.analysis.implied_overpricing || 0;
          
          let sizePct = overpricing >= 0.05 ? 0.5 : overpricing >= 0.03 ? 0.3 : 0;
          
          if (sizePct > 0 && ep > 0.8 && ep < 1) {
            const cost = scanEffectiveCapital * (config.executor.maxPositionPredictPct || 0.03) * sizePct;
            const qty = cost / ep;

            // FIX: Use base_rate_estimate from Gemini (not estimated_probability!)
            // base_rate_estimate = Gemini's estimate of YES probability
            // e.g., 0.004 means YES has 0.4% real probability
            const baseRate = result.analysis.base_rate_estimate || 0.01;  // Default 1% if missing
            const pNo = 1 - baseRate;  // P(NO) = 99% if base_rate = 1%
            
            console.log(`[DEBUG:SL] ${c.marketQuestion.slice(0, 40)} | base_rate=${(baseRate*100).toFixed(2)}% | P(NO)=${(pNo*100).toFixed(1)}% | NO_price=${(ep*100).toFixed(1)}¢`);
            
            const tradeId = await safeOpenTrade({
              marketId: c.marketId,
              eventId: c.eventId,
              category: c.category,
              eventTitle: c.eventTitle,
              marketQuestion: c.marketQuestion,
              side,
              entryPrice: ep,
              quantity: qty,
              cost,
              ourProbability: pNo,  // P(NO) = 1 - base_rate
              confidence: result.analysis.confidence || 0.5,
              geminiEdge: overpricing,
              streamType: 'short_low',
              oracleRisk: risks.oracleRisk,
              washRisk: risks.washRisk,
            }, metrics);
            if (tradeId) {
              newTrades++;
              console.log(`[Trade] 💰 short_low/buy_no ${c.marketQuestion.slice(0, 40)} @ ${(ep*100).toFixed(1)}¢ | overpricing ${(overpricing*100).toFixed(1)}% | $${cost.toFixed(0)}`);
            }
          }
        }
      }
      metrics.stopTimer('short_low');

      // ==============================
      // Stream 4: Breakout (news-driven)
      // ==============================
      // Only analyze if we have news enrichment
      metrics.startTimer('breakout');
      if (news.isEnabled()) {
        console.log(`\n[Stream 4: Breakout] Checking ${breakoutToAnalyze.length} candidates for news triggers...`);

        for (const c of breakoutToAnalyze) {
          const newsData = await news.enrichEvent({ eventId: c.eventId, title: c.eventTitle, marketQuestion: c.marketQuestion });
          
          // Only proceed if there's significant news
          if (!newsData || newsData.severity < 0.5) continue;

          console.log(`[Breakout] 📰 ${c.marketQuestion.slice(0, 40)} — news severity: ${(newsData.severity * 100).toFixed(0)}%`);

          // Use ensemble for high-severity news events
          const result = await ensemble.analyzeWithEnsemble(c, newsData.summary);
          if (!result?.analysis) continue;

          // Log calibration data for breakout ensemble
          if (result.rawResults) {
            for (const [modelKey, modelResult] of Object.entries(result.rawResults)) {
              if (modelResult?.analysis) {
                const modelName = modelResult.model || modelKey;
                const prob = modelResult.analysis.estimatedProbability;
                if (prob != null) {
                  await db.logCalibration(modelName, c.marketId, c.eventId, prob,
                    result.analysis?.estimatedProbability || prob, modelResult.analysis.confidence || 0.5, 'breakout');
                }
              }
            }
          }

          const edge = result.analysis.edge || 0;
          if (edge >= (config.analyzer.minEdgeBreakout || 0.15) && result.analysis.recommendation === 'buy_yes') {
            const risks = evaluateRisk(result, config);
            const rejection = shouldReject(risks, config);
            
            if (!rejection.reject) {
              const ep = c.currentOdds?.yes ?? 0;
              const sizePct = edge >= 0.25 ? 0.8 : edge >= 0.15 ? 0.5 : 0;
              
              if (sizePct > 0 && ep > 0 && ep < 0.5) {
                const cost = scanEffectiveCapital * (config.executor.maxPositionPredictPct || 0.03) * sizePct;
                const qty = cost / ep;

                const tradeId = await safeOpenTrade({
                  marketId: c.marketId,
                  eventId: c.eventId,
                  category: c.category,
                  eventTitle: c.eventTitle,
                  marketQuestion: c.marketQuestion,
                  side: 'buy_yes',
                  entryPrice: ep,
                  quantity: qty,
                  cost,
                  ourProbability: result.analysis.estimatedProbability || 0.5,
                  confidence: result.analysis.confidence || 0.5,
                  geminiEdge: edge,
                  streamType: 'breakout',
                  oracleRisk: risks.oracleRisk,
                  washRisk: risks.washRisk,
                }, metrics);
                if (tradeId) {
                  newTrades++;
                  console.log(`[Trade] 🔥 breakout/buy_yes ${c.marketQuestion.slice(0, 40)} @ ${(ep*100).toFixed(1)}¢ | edge ${(edge*100).toFixed(1)}% | $${cost.toFixed(0)}`);
                }
              }
            }
          }
        }
      }
      metrics.stopTimer('breakout');

      // ==============================
      // Check exits (using new exit-manager)
      // ==============================
      const openTrades = await db.getOpenTrades();
      let exitCount = 0;

      // Build price map from fresh scan data
      const priceMap = {};
      for (const c of [...blackSwanCandidates, ...shortLowCandidates, ...breakoutCandidates]) {
        priceMap[c.marketId] = { yes: c.currentOdds?.yes ?? 0, no: c.currentOdds?.no ?? 0 };
      }

      // Fetch prices for open positions not in current scan (critical fix)
      const missingMarketIds = openTrades
        .filter(t => !priceMap[t.market_id])
        .map(t => t.market_id);
      
      if (missingMarketIds.length > 0) {
        console.log(`[Exit] Fetching prices for ${missingMarketIds.length} positions not in scan...`);
        const priceResults = await Promise.allSettled(
          missingMarketIds.map(async (marketId) => {
            const market = await scanner.api.getMarket(marketId);
            if (!market) return { marketId, ok: false };
            const prices = typeof market.outcomePrices === 'string'
              ? JSON.parse(market.outcomePrices)
              : market.outcomePrices;
            const yes = parseFloat(prices?.[0] ?? market.bestAsk ?? 0);
            const no = parseFloat(prices?.[1] ?? market.bestBid ?? 0) || (1 - yes);
            return { marketId, yes, no, ok: true };
          })
        );
        for (const result of priceResults) {
          if (result.status === 'fulfilled' && result.value.ok) {
            const { marketId, yes, no } = result.value;
            priceMap[marketId] = { yes, no };
          } else if (result.status === 'rejected') {
            console.error(`[Exit] Failed to fetch price: ${result.reason?.message || result.reason}`);
          }
        }
      }

      for (const t of openTrades) {
        const px = priceMap[t.market_id];
        if (!px) {
          console.warn(`[Exit] ⚠️ No price available for position ${t.market_id?.slice(0,8)} - cannot check exit`);
          continue;
        }

        // Current YES price (exit-manager expects YES price)
        const currentYesPrice = px.yes;
        const ep = Number(t.entry_price);
        const qty = Number(t.quantity);
        const cost = Number(t.cost);
        const streamType = t.strategy_type || t.stream_type || 'standard';

        // Use new exit-manager for comprehensive exit checks
        const exitCheck = checkExit(
          { ...t, strategy_type: streamType },
          currentYesPrice,
          null  // We don't have updated probability estimate here
        );

        if (exitCheck.shouldExit) {
          // Calculate P&L based on side
          let exitPrice, exitValue;
          if (t.side === 'buy_yes') {
            exitPrice = currentYesPrice;
            exitValue = currentYesPrice * qty;
          } else if (t.side === 'buy_no') {
            exitPrice = 1 - currentYesPrice;  // NO price
            exitValue = (1 - currentYesPrice) * qty;
          } else {
            exitPrice = currentYesPrice;
            exitValue = currentYesPrice * qty;
          }
          
          const pnl = exitValue - cost;
          
          await db.closeTrade(t.id, {
            exitPrice,
            revenue: exitValue,
            reason: exitCheck.reason,
            pnl,
            roi: cost > 0 ? pnl / cost : 0,
          });
          
          exitCount++;
          const emoji = pnl >= 0 ? '💰' : '🛑';
          const urgencyEmoji = exitCheck.urgency === 'critical' ? '🚨' : exitCheck.urgency === 'high' ? '⚠️' : '';
          console.log(`[Exit] ${emoji}${urgencyEmoji} ${exitCheck.reason.split(':')[0]}: ${t.market_question?.slice(0, 35)} | P&L $${pnl.toFixed(2)}`);
        }
      }
      
      // Log exit config being used
      if (exitCount > 0) {
        console.log(`[Exit] Closed ${exitCount} positions using exit-manager v2`);
      }

      // Record exposure gauges
      const riskStatus = await getRiskStatus(db, config);
      metrics.gauge('exposure', riskStatus.exposure);
      metrics.gauge('positions', riskStatus.positionCount);
      metrics.gauge('daily_pnl', riskStatus.dailyPnl);

      const elapsed = Date.now() - t0;
      await db.completeScanRun(runId, {
        events: blackSwanCandidates.length + shortLowCandidates.length,
        markets: blackSwanCandidates.length + shortLowCandidates.length + multiOutcomeBundles.reduce((s, b) => s + b.marketCount, 0),
        candidates: savedOpps.length,
        elapsedMs: elapsed,
      });

      // Update open position prices
      await updateOpenPositionPrices(db, priceMap);

      // Update high-water mark if NAV increased
      try {
        const postNavData = await db.getNetAssetValue(initialCapital);
        const updated = await db.updateHighWaterMark(postNavData.nav);
        if (updated) {
          console.log(`[NAV] New high-water mark: $${postNavData.nav.toFixed(0)}`);
        }
      } catch (e) {
        console.error('[NAV] High-water mark update error:', e.message);
      }

      // Periodic snapshot pruning (every 12th scan)
      if (scanCount % 12 === 0) {
        try { await db.pruneOldSnapshots(7); } catch (e) { console.error('[DB] Prune error:', e.message); }
      }

      const stats = await db.getTradeStats();
      const unrealizedPnl = await db.getTotalUnrealizedPnl();
      console.log(`\n[Done] ${elapsed}ms | +${newTrades} -${exitCount} trades | Open: ${stats.open_trades} | Realized P&L: $${Number(stats.total_pnl).toFixed(2)} | Unrealized: $${unrealizedPnl.toFixed(2)}`);
      console.log(metrics.summary());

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

  console.log(`\n[Running] Next scan in ${config.scanner.fullScanIntervalMs / 1000}s | Dashboard: http://localhost:${dashPort}`);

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
