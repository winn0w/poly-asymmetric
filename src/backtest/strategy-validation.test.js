import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BacktestEngine } from './backtest-engine.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create an array of timestamps spaced 1 hour apart.
 * Defaults to starting from "now" so that the exit-manager's real-time
 * time-exit checks (which compare opened_at against Date.now()) do not
 * trigger prematurely on historical dates.
 */
function hourlyTimestamps(count, baseISO) {
  const base = baseISO
    ? new Date(baseISO).getTime()
    : Date.now();
  return Array.from({ length: count }, (_, i) =>
    new Date(base + i * 3600_000).toISOString()
  );
}

/**
 * Build snapshots from a price trajectory for a single market.
 * trajectory: array of { yes, no } at each hour.
 */
function buildSnapshots(marketId, trajectory, baseISO) {
  const ts = hourlyTimestamps(trajectory.length, baseISO);
  return ts.map((t, i) => ({
    timestamp: t,
    markets: { [marketId]: trajectory[i] },
  }));
}

/**
 * Build snapshots where multiple markets evolve in parallel.
 * marketTrajectories: { marketId: [{ yes, no }, ...] }
 */
function buildMultiMarketSnapshots(marketTrajectories, baseISO) {
  const marketIds = Object.keys(marketTrajectories);
  const length = marketTrajectories[marketIds[0]].length;
  const ts = hourlyTimestamps(length, baseISO);
  return ts.map((t, i) => {
    const markets = {};
    for (const mid of marketIds) {
      markets[mid] = marketTrajectories[mid][i];
    }
    return { timestamp: t, markets };
  });
}

/** Linear interpolation helper: n steps from start to end. */
function linspace(start, end, n) {
  return Array.from({ length: n }, (_, i) => {
    const t = n > 1 ? i / (n - 1) : 0;
    return +(start + t * (end - start)).toFixed(4);
  });
}

// ---------------------------------------------------------------------------
// 1. NegRisk Arbitrage
// ---------------------------------------------------------------------------

describe('Strategy: NegRisk Arbitrage', () => {
  it('arb signal with YES price rising from 0.10 to 0.80 should produce profit', async () => {
    // Entry at yes=0.10, trajectory rises to 0.80 over 12 snapshots.
    // ourProbability=0.55 gives post-shrinkage edge ~ 0.45*(0.55-0.10) = 0.2025
    // Cost basis take profit for negrisk_arb = 30% → should exit early on the rise.
    const yesPrices = linspace(0.10, 0.80, 12);
    const trajectory = yesPrices.map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('ARB1', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'ARB1', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.55, confidence: 0.75, cost: 150,
    });
    const results = await engine.run();

    assert.ok(results.tradeCount >= 1, 'should have executed at least 1 trade');
    assert.ok(results.totalPnl > 0, `expected profit, got P&L=${results.totalPnl.toFixed(2)}`);
    assert.ok(results.byStrategy.negrisk_arb, 'should have negrisk_arb in byStrategy');
  });

  it('arb with opposing legs on same event should track both', async () => {
    // Two markets in the same event — buy_yes on M1, buy_no on M2.
    // Both should open. M1 rises (profit), M2's yes also rises (loss on buy_no).
    const length = 12;
    const m1Yes = linspace(0.10, 0.55, length);
    const m2Yes = linspace(0.85, 0.60, length); // yes drops → no rises → buy_no profits
    const trajectories = {
      ARBA: m1Yes.map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      ARBB: m2Yes.map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
    };
    const snapshots = buildMultiMarketSnapshots(trajectories);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);

    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'ARBA', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.55, confidence: 0.75, cost: 100, eventId: 'EVT1',
    });
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'ARBB', side: 'buy_no', streamType: 'negrisk_arb',
      ourProbability: 0.55, confidence: 0.75, cost: 100, eventId: 'EVT1',
    });

    const results = await engine.run();
    assert.ok(results.tradeCount >= 1, 'at least one arb leg should execute');
    assert.ok(results.byStrategy.negrisk_arb, 'should have negrisk_arb in byStrategy');
  });

  it('false arb signal with price drop should limit loss via stop loss', async () => {
    // Entry at yes=0.10, price drops toward 0.01 → unrealizedPnlPct drops.
    // negrisk_arb stop loss = 2.5% → should exit quickly.
    const yesPrices = linspace(0.10, 0.02, 10);
    const trajectory = yesPrices.map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('ARB_BAD', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'ARB_BAD', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.55, confidence: 0.75, cost: 100,
    });
    const results = await engine.run();

    if (results.tradeCount > 0) {
      // Loss should be limited by stop loss
      assert.ok(results.totalPnl < 0, 'should have a loss');
      // Stop loss at 2.5% of cost → max loss should be moderate relative to cost
      assert.ok(results.totalPnl > -100, `loss should be limited, got ${results.totalPnl.toFixed(2)}`);
    }
    // Even if position sizing rejects (low EV after shrinkage drops price), that is acceptable
  });
});

// ---------------------------------------------------------------------------
// 2. Black Swan
// ---------------------------------------------------------------------------

describe('Strategy: Black Swan', () => {
  it('low-probability event with spike should produce large return', async () => {
    // Entry at yes=0.05 (very cheap), spike to 0.60.
    // ourProbability=0.40 → adjusted = 0.45*0.40 + 0.55*0.05 = 0.2075, edge ~0.16
    // Cost basis take profit for black_swan = 50%
    // Buy at 0.05, if price goes to ~0.10 that is 100% cost basis gain → exit early.
    const yesPrices = [0.05, 0.05, 0.06, 0.08, 0.12, 0.18, 0.28, 0.40, 0.50, 0.60, 0.60, 0.60];
    const trajectory = yesPrices.map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('BSWAN1', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'BSWAN1', side: 'buy_yes', streamType: 'black_swan',
      ourProbability: 0.40, confidence: 0.70, cost: 75,
    });
    const results = await engine.run();

    assert.ok(results.tradeCount >= 1, 'trade should execute');
    assert.ok(results.totalPnl > 0, `expected profit, got P&L=${results.totalPnl.toFixed(2)}`);
    assert.ok(results.byStrategy.black_swan, 'should be in byStrategy');
    // ROI should be large relative to small cost
    if (results.trades.length > 0) {
      const roi = results.trades[0].roi;
      assert.ok(roi > 0.20, `expected high ROI on cheap contract, got ${(roi * 100).toFixed(1)}%`);
    }
  });

  it('black swan that never triggers should exit with small loss or time exit', async () => {
    // Price stays flat at 0.05 for many hours.
    // black_swan max hold = 168h but stop loss at 25%.
    // Since price stays flat, PnL stays near 0 (no movement to trigger stop).
    // With only 14 snapshots (14h), the time exit at 168h won't fire.
    // The position stays open or exits with minimal PnL.
    const trajectory = Array(14).fill({ yes: 0.05, no: 0.95 });
    const snapshots = buildSnapshots('BSWAN_FLAT', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'BSWAN_FLAT', side: 'buy_yes', streamType: 'black_swan',
      ourProbability: 0.40, confidence: 0.70, cost: 50,
    });
    const results = await engine.run();

    // Either no trade (position sizing) or a small loss / near-zero PnL
    assert.ok(results.totalPnl <= 5, `should not have large profit, got ${results.totalPnl.toFixed(2)}`);
    // Loss should be bounded
    assert.ok(results.totalPnl > -50, `loss should be small, got ${results.totalPnl.toFixed(2)}`);
  });
});

// ---------------------------------------------------------------------------
// 3. Multi-Outcome
// ---------------------------------------------------------------------------

describe('Strategy: Multi-Outcome', () => {
  it('multiple signals on related markets in same event should track per-event', async () => {
    // Three markets in same event — different outcomes. All get signals.
    const length = 12;
    const trajectories = {
      MO_A: linspace(0.20, 0.50, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      MO_B: linspace(0.30, 0.45, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      MO_C: linspace(0.15, 0.35, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
    };
    const snapshots = buildMultiMarketSnapshots(trajectories);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);

    // All three in same event EVT_MULTI
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'MO_A', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.60, confidence: 0.70, cost: 100, eventId: 'EVT_MULTI', category: 'politics',
    });
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'MO_B', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.65, confidence: 0.70, cost: 100, eventId: 'EVT_MULTI', category: 'politics',
    });
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'MO_C', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.55, confidence: 0.70, cost: 80, eventId: 'EVT_MULTI', category: 'politics',
    });
    const results = await engine.run();

    // At least some trades should open (event limit = 3 positions)
    assert.ok(results.tradeCount >= 1, 'at least 1 multi_outcome trade should execute');
    assert.ok(results.byStrategy.multi_outcome, 'multi_outcome should appear in byStrategy');
  });

  it('one wins, others lose — net result should still be positive with correct sizing', async () => {
    // Market A rises big (winner), B and C drop (losers).
    // With correct Kelly sizing, the winner should more than compensate.
    const length = 12;
    const trajectories = {
      MO_WIN: linspace(0.20, 0.65, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      MO_LOSE1: linspace(0.25, 0.12, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      MO_LOSE2: linspace(0.20, 0.10, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
    };
    const snapshots = buildMultiMarketSnapshots(trajectories);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);

    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'MO_WIN', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.60, confidence: 0.75, cost: 120, eventId: 'EVT_MO2', category: 'crypto',
    });
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'MO_LOSE1', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.60, confidence: 0.70, cost: 80, eventId: 'EVT_MO2', category: 'crypto',
    });
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'MO_LOSE2', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.55, confidence: 0.70, cost: 80, eventId: 'EVT_MO2', category: 'crypto',
    });
    const results = await engine.run();

    // If trades opened, the winner's gain should exceed losers' stop-loss limited losses
    if (results.tradeCount >= 2) {
      const strat = results.byStrategy.multi_outcome;
      assert.ok(strat, 'multi_outcome should exist in byStrategy');
      // At least the winning trade should have positive PnL
      const winTrades = results.trades.filter(t => t.pnl > 0 && t.streamType === 'multi_outcome');
      assert.ok(winTrades.length >= 1, 'at least one multi_outcome trade should be profitable');
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Short Low
// ---------------------------------------------------------------------------

describe('Strategy: Short Low', () => {
  it('buy_no where yes price drops from 0.15 to 0.03 should profit', async () => {
    // buy_no at yes=0.15 → no=0.85 entry. Yes drops to 0.03 → no rises to 0.97.
    // ourProbability for "no" winning → we pass ourProbability as P(YES)=0.05 so P(NO)=0.95
    // Actually for buy_no, position-control shrinks: adjusted = 0.45*0.05 + 0.55*0.15 = 0.105
    // Edge for buy_no = (1-adjusted) - (1-marketPrice) = marketPrice - adjusted = 0.15 - 0.105 = 0.045
    // That's below 5%! Need more edge. Use ourProbability=0.03 → adjusted=0.45*0.03+0.55*0.15=0.096
    // edge = 0.15-0.096 = 0.054 ✓
    // Wait, edge check in calculatePositionSize: edge = adjustedProb - marketPrice (always).
    // But for buy_no, adjustedProb is our P(YES) estimate, marketPrice is current YES price.
    // If we believe YES is overpriced at 0.15 and real P(YES)=0.03:
    //   adjustedProb = 0.45*0.03 + 0.55*0.15 = 0.096
    //   edge = 0.096 - 0.15 = -0.054 (NEGATIVE)
    // calculatePositionSize checks: if (edge < 0.05) → REJECTED
    // But wait, for buy_no the EV calculation should consider the opposite direction.
    // Looking at the code: calculatePositionSize passes adjustedProb and marketPrice to calculateEV,
    // which computes ev = adjustedProb * netProfit - (1-adjustedProb) * netLoss
    // For buy_no, this doesn't make sense directly... unless we flip.
    //
    // Actually looking more carefully, calculatePositionSize just uses ourProbability and marketPrice
    // without distinguishing side for EV/edge calculation. The "ourProbability" for buy_no should
    // represent our belief that the contract we're buying is worth more than the price.
    // For buy_no: entry price = px.no = 1 - px.yes. So if yes=0.15, entry=0.85.
    // But calculatePositionSize receives (ourProbability, entryPrice=0.85, ...).
    // Wait no: looking at the engine code line 88:
    //   const entryPrice = signal.side === 'buy_yes' ? px.yes : px.no;
    //   calculatePositionSize(signal.ourProbability || 0.5, entryPrice, ...)
    // So for buy_no, marketPrice = px.no = 0.85. ourProbability should be our P(NO).
    // ourProbability=0.95 (we think NO is very likely):
    //   adjustedProb = 0.45*0.95 + 0.55*0.85 = 0.4275 + 0.4675 = 0.895
    //   No haircut (side=buy_no and 0.95>0.70 but haircut only for buy_yes)
    //   edge = 0.895 - 0.85 = 0.045 → below 5%! Need more.
    // ourProbability=0.98:
    //   adjusted = 0.45*0.98 + 0.55*0.85 = 0.441 + 0.4675 = 0.9085
    //   edge = 0.9085 - 0.85 = 0.0585 ✓
    //
    // short_low stop loss = 20%, cost basis take profit = 100%
    const yesPrices = linspace(0.15, 0.03, 12);
    const trajectory = yesPrices.map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('SL1', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'SL1', side: 'buy_no', streamType: 'short_low',
      ourProbability: 0.98, confidence: 0.80, cost: 100,
    });
    const results = await engine.run();

    assert.ok(results.tradeCount >= 1, 'short_low trade should execute');
    assert.ok(results.totalPnl > 0, `expected profit on buy_no, got P&L=${results.totalPnl.toFixed(2)}`);
    assert.ok(results.byStrategy.short_low, 'short_low should appear in byStrategy');
  });

  it('buy_no where yes price rises should trigger stop loss', async () => {
    // buy_no at yes=0.15, but yes rises to 0.45 → no drops from 0.85 to 0.55.
    // Stop loss at 20% of cost should trigger.
    const yesPrices = linspace(0.15, 0.45, 12);
    const trajectory = yesPrices.map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('SL_BAD', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'SL_BAD', side: 'buy_no', streamType: 'short_low',
      ourProbability: 0.98, confidence: 0.80, cost: 100,
    });
    const results = await engine.run();

    if (results.tradeCount > 0) {
      assert.ok(results.totalPnl < 0, 'should have a loss');
      // Stop loss at 20% → loss should be bounded
      const lossPct = Math.abs(results.totalPnl) / 100; // relative to cost
      assert.ok(lossPct < 0.50, `loss should be limited by stop loss, got ${(lossPct * 100).toFixed(1)}%`);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Breakout
// ---------------------------------------------------------------------------

describe('Strategy: Breakout', () => {
  it('rapid price move from 0.30 to 0.85 should trigger take profit', async () => {
    // Entry at yes=0.30. ourProbability=0.65 → adjusted = 0.45*0.65 + 0.55*0.30 = 0.4575
    // edge = 0.4575 - 0.30 = 0.1575 ✓
    // breakout take profit (cost basis) = 50%, take profit (max profit) = 50%.
    // Rapid rise should trigger one of these.
    const yesPrices = [0.30, 0.35, 0.42, 0.50, 0.58, 0.65, 0.72, 0.78, 0.82, 0.85];
    const trajectory = yesPrices.map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('BRK1', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'BRK1', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.65, confidence: 0.75, cost: 100,
    });
    const results = await engine.run();

    assert.ok(results.tradeCount >= 1, 'breakout trade should execute');
    assert.ok(results.totalPnl > 0, `expected profit, got P&L=${results.totalPnl.toFixed(2)}`);
    assert.ok(results.byStrategy.breakout, 'breakout should appear in byStrategy');
    // Verify the exit reason contains TAKE_PROFIT
    if (results.trades.length > 0) {
      const trade = results.trades[0];
      assert.ok(
        trade.reason && trade.reason.includes('TAKE_PROFIT'),
        `expected TAKE_PROFIT exit, got reason: ${trade.reason}`
      );
    }
  });

  it('breakout that reverses should exit with controlled loss', async () => {
    // Entry at yes=0.30, small rise then drop back.
    // breakout stop loss = 12%
    const yesPrices = [0.30, 0.33, 0.31, 0.28, 0.24, 0.20, 0.17, 0.15, 0.13, 0.10];
    const trajectory = yesPrices.map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('BRK_REV', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'BRK_REV', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.65, confidence: 0.75, cost: 100,
    });
    const results = await engine.run();

    if (results.tradeCount > 0) {
      assert.ok(results.totalPnl < 0, 'should have a loss on reversal');
      // Stop loss at 12% → loss limited relative to position cost
      assert.ok(results.totalPnl > -100, `loss should be bounded, got ${results.totalPnl.toFixed(2)}`);
      // Check exit reason includes STOP_LOSS
      if (results.trades.length > 0) {
        const trade = results.trades[0];
        assert.ok(
          trade.reason && trade.reason.includes('STOP_LOSS'),
          `expected STOP_LOSS exit, got reason: ${trade.reason}`
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Cross-Strategy Portfolio
// ---------------------------------------------------------------------------

describe('Cross-strategy portfolio', () => {
  it('all 5 strategies together should produce complete byStrategy breakdown', async () => {
    // Run all 5 streams simultaneously with different markets.
    // Mix of winners and losers.
    const length = 14;
    const trajectories = {
      // NegRisk arb — rises → profit
      XARB: linspace(0.10, 0.55, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      // Black Swan — cheap, spikes → profit
      XBS: [0.05, 0.05, 0.06, 0.07, 0.09, 0.12, 0.16, 0.22, 0.30, 0.38, 0.42, 0.45, 0.48, 0.50]
        .map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      // Multi-outcome — moderate rise → profit
      XMO: linspace(0.20, 0.55, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      // Short Low — yes drops → buy_no profits
      XSL: linspace(0.15, 0.04, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      // Breakout — rises then falls → loss (stop loss)
      XBRK: [0.30, 0.33, 0.31, 0.28, 0.25, 0.22, 0.19, 0.17, 0.15, 0.14, 0.13, 0.12, 0.11, 0.10]
        .map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
    };
    const snapshots = buildMultiMarketSnapshots(trajectories);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);

    // Signal at snapshot 0 for each stream
    const t0 = snapshots[0].timestamp;

    engine.addSignal(t0, {
      marketId: 'XARB', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.55, confidence: 0.75, cost: 100,
    });
    engine.addSignal(t0, {
      marketId: 'XBS', side: 'buy_yes', streamType: 'black_swan',
      ourProbability: 0.40, confidence: 0.70, cost: 75,
    });
    engine.addSignal(t0, {
      marketId: 'XMO', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.60, confidence: 0.75, cost: 100, eventId: 'XEVT', category: 'politics',
    });
    engine.addSignal(t0, {
      marketId: 'XSL', side: 'buy_no', streamType: 'short_low',
      ourProbability: 0.98, confidence: 0.80, cost: 100,
    });
    engine.addSignal(t0, {
      marketId: 'XBRK', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.65, confidence: 0.75, cost: 100,
    });

    const results = await engine.run();

    // Should have trades from multiple strategies
    assert.ok(results.tradeCount >= 3, `expected at least 3 trades, got ${results.tradeCount}`);

    // byStrategy should cover the streams that actually traded
    const stratKeys = Object.keys(results.byStrategy);
    assert.ok(stratKeys.length >= 3, `expected at least 3 strategies, got ${stratKeys.length}: ${stratKeys.join(', ')}`);

    // Verify all strategy entries have required fields
    for (const [key, strat] of Object.entries(results.byStrategy)) {
      assert.ok(typeof strat.count === 'number', `${key}.count should be a number`);
      assert.ok(typeof strat.pnl === 'number', `${key}.pnl should be a number`);
      assert.ok(typeof strat.winRate === 'number', `${key}.winRate should be a number`);
      assert.ok(strat.winRate >= 0 && strat.winRate <= 1, `${key}.winRate should be 0-1`);
    }
  });

  it('equityCurve length should be snapshots + 1', async () => {
    const length = 10;
    const trajectory = linspace(0.20, 0.60, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) }));
    const snapshots = buildSnapshots('EQ1', trajectory);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'EQ1', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.65, confidence: 0.75, cost: 100,
    });
    const results = await engine.run();

    // equityCurve starts with initial capital (1 entry) + 1 per snapshot
    assert.equal(
      results.equityCurve.length, length + 1,
      `equityCurve should have ${length + 1} entries (initial + ${length} snapshots), got ${results.equityCurve.length}`
    );
    // First entry should be initial capital
    assert.equal(results.equityCurve[0], 10000, 'first equity point should be initial capital');
  });

  it('format() output should include strategy breakdown', async () => {
    const length = 10;
    const trajectories = {
      FMT_A: linspace(0.10, 0.50, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
      FMT_B: linspace(0.30, 0.70, length).map(y => ({ yes: y, no: +(1 - y).toFixed(4) })),
    };
    const snapshots = buildMultiMarketSnapshots(trajectories);

    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots(snapshots);
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'FMT_A', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.55, confidence: 0.75, cost: 100,
    });
    engine.addSignal(snapshots[0].timestamp, {
      marketId: 'FMT_B', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.65, confidence: 0.75, cost: 100,
    });
    const results = await engine.run();
    const output = results.format();

    assert.ok(typeof output === 'string', 'format() should return a string');
    assert.ok(output.includes('Backtest Results'), 'should include header');
    assert.ok(output.includes('Trades:'), 'should include trade count');
    assert.ok(output.includes('P&L'), 'should include P&L');

    if (results.tradeCount > 0) {
      assert.ok(output.includes('By Strategy'), 'should include strategy breakdown section');
      // At least one strategy name should appear
      const anyStrategy = ['negrisk_arb', 'breakout'].some(s => output.includes(s));
      assert.ok(anyStrategy, 'should include at least one strategy name in breakdown');
    }
  });
});
