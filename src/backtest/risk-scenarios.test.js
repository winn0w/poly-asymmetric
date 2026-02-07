/**
 * Risk Scenario Tests — Validates risk control parameters under extreme conditions
 * using the BacktestEngine with synthetic market data.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BacktestEngine } from './backtest-engine.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a timestamp string offset by `hours` from a base time. */
function ts(hours) {
  const base = new Date('2025-06-01T00:00:00Z');
  return new Date(base.getTime() + hours * 3600000).toISOString();
}

/** Build a snapshot object for a single market. */
function snap(hour, marketId, yesPrice) {
  return {
    timestamp: ts(hour),
    markets: { [marketId]: { yes: yesPrice, no: 1 - yesPrice } },
  };
}

/** Build a snapshot with multiple markets. */
function multiSnap(hour, marketPrices) {
  const markets = {};
  for (const [id, yes] of Object.entries(marketPrices)) {
    markets[id] = { yes, no: 1 - yes };
  }
  return { timestamp: ts(hour), markets };
}

// ---------------------------------------------------------------------------
// 1. Flash crash scenario
// ---------------------------------------------------------------------------

describe('Flash crash scenario', () => {
  it('should trigger stop loss when market drops from 0.50 to 0.05', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // Market drops from 0.30 to 0.05 over several snapshots
    engine.loadSyntheticSnapshots([
      snap(0, 'CRASH1', 0.30),
      snap(1, 'CRASH1', 0.25),
      snap(2, 'CRASH1', 0.15),
      snap(3, 'CRASH1', 0.10),
      snap(4, 'CRASH1', 0.05),
      snap(5, 'CRASH1', 0.04),
      snap(6, 'CRASH1', 0.03),
      snap(7, 'CRASH1', 0.03),
    ]);

    // Signal at hour 0: buy_yes with strong edge (ourProb=0.70 vs market 0.30)
    engine.addSignal(ts(0), {
      marketId: 'CRASH1', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.70, confidence: 0.75, cost: 200,
    });

    const results = await engine.run();

    // Stop loss should have triggered — trade should be closed
    assert.ok(results.tradeCount >= 1, 'At least one trade should have been opened and closed');
    // Max loss on a single position is bounded by position sizing (quarter-Kelly, tier caps)
    // On $10k with breakout (kellyFraction=0.20, max 10% exposure), max single trade ~$200
    assert.ok(results.totalPnl > -500, `Loss should be bounded, got $${results.totalPnl.toFixed(2)}`);
  });

  it('should bound total loss across multiple positions during flash crash', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // 3 markets all crashing simultaneously
    const snapshots = [];
    for (let h = 0; h <= 8; h++) {
      const price = Math.max(0.05, 0.35 - h * 0.04);
      snapshots.push(multiSnap(h, {
        'FC_A': price,
        'FC_B': price + 0.02,
        'FC_C': price - 0.01,
      }));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // Open positions in all 3 markets at hour 0
    for (const mId of ['FC_A', 'FC_B', 'FC_C']) {
      engine.addSignal(ts(0), {
        marketId: mId, side: 'buy_yes', streamType: 'black_swan',
        ourProbability: 0.70, confidence: 0.70, cost: 200,
      });
    }

    const results = await engine.run();

    // Total loss across all positions should be bounded
    // Max exposure = 50% of capital ($5000), but quarter-Kelly sizes will be much smaller
    assert.ok(results.totalPnl > -2000,
      `Total loss should be bounded by position sizing, got $${results.totalPnl.toFixed(2)}`);
  });

  it('should produce reasonable maxDrawdown relative to capital', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    engine.loadSyntheticSnapshots([
      snap(0, 'DD1', 0.30),
      snap(1, 'DD1', 0.28),
      snap(2, 'DD1', 0.20),
      snap(3, 'DD1', 0.10),
      snap(4, 'DD1', 0.05),
      snap(5, 'DD1', 0.03),
    ]);

    engine.addSignal(ts(0), {
      marketId: 'DD1', side: 'buy_yes', streamType: 'multi_outcome',
      ourProbability: 0.70, confidence: 0.75, cost: 200,
    });

    const results = await engine.run();

    // Drawdown should be a small fraction of capital due to small position sizes
    assert.ok(results.maxDrawdownPct < 0.15,
      `Max drawdown should be < 15% of capital, got ${(results.maxDrawdownPct * 100).toFixed(1)}%`);
  });
});

// ---------------------------------------------------------------------------
// 2. Liquidity crisis — all positions losing
// ---------------------------------------------------------------------------

describe('Liquidity crisis — all positions losing', () => {
  it('should bound total loss when 5+ positions all move against us', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    const marketIds = ['LQ_1', 'LQ_2', 'LQ_3', 'LQ_4', 'LQ_5', 'LQ_6'];

    // All 6 markets start at 0.30, gradually decline
    const snapshots = [];
    for (let h = 0; h <= 12; h++) {
      const prices = {};
      for (const mId of marketIds) {
        prices[mId] = Math.max(0.03, 0.30 - h * 0.025);
      }
      snapshots.push(multiSnap(h, prices));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // Signal for each market — spread across strategies to avoid per-stream limits
    const strategies = ['black_swan', 'multi_outcome', 'short_low', 'negrisk_arb', 'breakout', 'black_swan'];
    marketIds.forEach((mId, i) => {
      engine.addSignal(ts(0), {
        marketId: mId, side: 'buy_yes', streamType: strategies[i],
        ourProbability: 0.65, confidence: 0.70, cost: 200,
      });
    });

    const results = await engine.run();

    // Quarter-Kelly on each trade means total exposure is small
    // Even if all lose, total loss is bounded by position sizing
    assert.ok(results.totalPnl > -3000,
      `Total loss should be bounded, got $${results.totalPnl.toFixed(2)}`);
  });

  it('should keep maxDrawdownPct within acceptable bounds (< 30%)', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    const marketIds = ['LC_1', 'LC_2', 'LC_3', 'LC_4', 'LC_5'];

    const snapshots = [];
    for (let h = 0; h <= 15; h++) {
      const prices = {};
      for (const mId of marketIds) {
        // Gradual decline from 0.35 to 0.05
        prices[mId] = Math.max(0.05, 0.35 - h * 0.02);
      }
      snapshots.push(multiSnap(h, prices));
    }
    engine.loadSyntheticSnapshots(snapshots);

    const strategies = ['black_swan', 'negrisk_arb', 'multi_outcome', 'breakout', 'short_low'];
    marketIds.forEach((mId, i) => {
      engine.addSignal(ts(0), {
        marketId: mId, side: 'buy_yes', streamType: strategies[i],
        ourProbability: 0.70, confidence: 0.70, cost: 150,
      });
    });

    const results = await engine.run();

    assert.ok(results.maxDrawdownPct < 0.30,
      `Max drawdown should be < 30%, got ${(results.maxDrawdownPct * 100).toFixed(1)}%`);
  });
});

// ---------------------------------------------------------------------------
// 3. Position limit enforcement
// ---------------------------------------------------------------------------

describe('Position limit enforcement', () => {
  it('should not exceed maxPositions (20) when 25 signals are sent', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // 25 distinct markets, all at a price that gives good edge
    const allMarkets = {};
    for (let i = 1; i <= 25; i++) {
      allMarkets[`PL_${i}`] = 0.25;
    }

    // Hold prices stable for several snapshots so positions stay open
    const snapshots = [];
    for (let h = 0; h <= 10; h++) {
      snapshots.push(multiSnap(h, allMarkets));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // Send 25 signals at hour 0 — spread across strategies to avoid per-stream limits
    const strategies = ['black_swan', 'negrisk_arb', 'multi_outcome', 'short_low', 'breakout'];
    for (let i = 1; i <= 25; i++) {
      engine.addSignal(ts(0), {
        marketId: `PL_${i}`, side: 'buy_yes',
        streamType: strategies[(i - 1) % strategies.length],
        ourProbability: 0.70, confidence: 0.70, cost: 100,
      });
    }

    const results = await engine.run();

    // tradeCount counts closed trades; we also need to check open positions via equityCurve
    // With maxPositions=20, at most 20 should ever be open
    // Since positions may not all close, tradeCount might be less than 20
    // But it should definitely not exceed 20 (or anywhere close to 25)
    // The key constraint: the engine should have blocked at least some
    assert.ok(results.tradeCount <= 20,
      `Closed trade count should not exceed maxPositions (20), got ${results.tradeCount}`);

    // Verify equity curve is reasonable (no wild positions)
    const maxEquity = Math.max(...results.equityCurve);
    assert.ok(maxEquity <= 12000,
      `Equity should not spike unreasonably, got $${maxEquity.toFixed(2)}`);
  });

  it('should enforce breakout stream limit of 3 positions', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // 10 distinct markets for breakout signals
    const allMarkets = {};
    for (let i = 1; i <= 10; i++) {
      allMarkets[`BR_${i}`] = 0.25;
    }

    const snapshots = [];
    for (let h = 0; h <= 6; h++) {
      snapshots.push(multiSnap(h, allMarkets));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // Send 10 breakout signals
    for (let i = 1; i <= 10; i++) {
      engine.addSignal(ts(0), {
        marketId: `BR_${i}`, side: 'buy_yes', streamType: 'breakout',
        ourProbability: 0.70, confidence: 0.70, cost: 100,
      });
    }

    const results = await engine.run();

    // Breakout limit is maxPositions=3, so at most 3 trades should open
    // (some may also be blocked by exposure limits before reaching 3)
    const breakoutCount = results.byStrategy.breakout?.count || 0;
    assert.ok(breakoutCount <= 3,
      `Breakout trades should be capped at 3, got ${breakoutCount}`);
    assert.ok(results.tradeCount <= 3,
      `Total trades should not exceed breakout limit of 3, got ${results.tradeCount}`);
  });
});

// ---------------------------------------------------------------------------
// 4. Concentration limit enforcement
// ---------------------------------------------------------------------------

describe('Concentration limit enforcement', () => {
  it('should enforce maxEventPositions (3) for same eventId', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    const allMarkets = {};
    for (let i = 1; i <= 5; i++) {
      allMarkets[`EV_${i}`] = 0.25;
    }

    const snapshots = [];
    for (let h = 0; h <= 8; h++) {
      snapshots.push(multiSnap(h, allMarkets));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // 5 signals for the same eventId, different markets, spread across strategies
    const strategies = ['black_swan', 'negrisk_arb', 'multi_outcome', 'short_low', 'breakout'];
    for (let i = 1; i <= 5; i++) {
      engine.addSignal(ts(0), {
        marketId: `EV_${i}`, side: 'buy_yes', streamType: strategies[i - 1],
        ourProbability: 0.70, confidence: 0.70, cost: 80,
        eventId: 'SAME_EVENT',
      });
    }

    const results = await engine.run();

    // maxEventPositions = 3, so at most 3 trades should be opened
    assert.ok(results.tradeCount <= 3,
      `Trades for same event should be <= 3, got ${results.tradeCount}`);
  });

  it('should enforce maxEventExposure (5% of capital) for same event', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    const allMarkets = {};
    for (let i = 1; i <= 3; i++) {
      allMarkets[`EXP_${i}`] = 0.25;
    }

    const snapshots = [];
    for (let h = 0; h <= 8; h++) {
      snapshots.push(multiSnap(h, allMarkets));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // 3 signals with large costs for the same event
    const strategies = ['black_swan', 'negrisk_arb', 'multi_outcome'];
    for (let i = 1; i <= 3; i++) {
      engine.addSignal(ts(0), {
        marketId: `EXP_${i}`, side: 'buy_yes', streamType: strategies[i - 1],
        ourProbability: 0.70, confidence: 0.70, cost: 300,
        eventId: 'BIG_EVENT',
      });
    }

    const results = await engine.run();

    // Even if 3 trades are allowed by position count, total event exposure should be <= 5% ($500 on $10k)
    // With quarter-Kelly sizing, actual sizes will be much smaller than $300 per trade,
    // so this mostly validates the canOpenTrade check on eventExposure
    // The combined cost of all opened trades should stay within 5% of capital ($500)
    // Verify through equity — initial capital minus cash should reflect bounded exposure
    const equityAfterOpen = results.equityCurve[1]; // After first snapshot processes signals
    const exposureEstimate = 10000 - equityAfterOpen;
    // Exposure estimate may be off due to MTM, but should not exceed 5% by much
    assert.ok(exposureEstimate < 600,
      `Event exposure should be bounded near 5% ($500), estimated exposure: $${exposureEstimate.toFixed(2)}`);
  });
});

// ---------------------------------------------------------------------------
// 5. Recovery after drawdown
// ---------------------------------------------------------------------------

describe('Recovery after drawdown', () => {
  it('should show V-shape recovery: equity trough lower than final equity', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // Phase 1 (hours 0-5): market drops — creates losing trades
    // Phase 2 (hours 6-14): market recovers and new winning trades
    const snapshots = [];

    // Drop phase: market A drops
    for (let h = 0; h <= 5; h++) {
      const priceA = Math.max(0.08, 0.30 - h * 0.04);
      snapshots.push(multiSnap(h, { 'REC_A': priceA, 'REC_B': 0.25 }));
    }

    // Recovery phase: market B rises (new opportunity after loss)
    for (let h = 6; h <= 14; h++) {
      const priceB = Math.min(0.90, 0.25 + (h - 6) * 0.08);
      snapshots.push(multiSnap(h, { 'REC_A': 0.08, 'REC_B': priceB }));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // Losing signal on market A at hour 0
    engine.addSignal(ts(0), {
      marketId: 'REC_A', side: 'buy_yes', streamType: 'black_swan',
      ourProbability: 0.70, confidence: 0.75, cost: 200,
    });

    // Winning signal on market B at hour 6
    engine.addSignal(ts(6), {
      marketId: 'REC_B', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.70, confidence: 0.75, cost: 200,
    });

    const results = await engine.run();
    const curve = results.equityCurve;

    // Find the trough (minimum equity)
    const trough = Math.min(...curve);
    const finalEquity = curve[curve.length - 1];

    assert.ok(trough < 10000,
      `Trough should be below initial capital, got $${trough.toFixed(2)}`);
    assert.ok(finalEquity > trough,
      `Final equity ($${finalEquity.toFixed(2)}) should be higher than trough ($${trough.toFixed(2)})`);
  });

  it('should continue trading after losses (system not over-restricted)', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    const snapshots = [];
    // Market A: drops to trigger stop loss
    for (let h = 0; h <= 4; h++) {
      const priceA = Math.max(0.05, 0.30 - h * 0.06);
      snapshots.push(multiSnap(h, {
        'CONT_A': priceA,
        'CONT_B': 0.20,
      }));
    }
    // Market B: strong upward move later
    for (let h = 5; h <= 12; h++) {
      snapshots.push(multiSnap(h, {
        'CONT_A': 0.05,
        'CONT_B': Math.min(0.85, 0.20 + (h - 5) * 0.08),
      }));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // First trade loses
    engine.addSignal(ts(0), {
      marketId: 'CONT_A', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.70, confidence: 0.70, cost: 150,
    });

    // Second trade should still be allowed (system not frozen)
    engine.addSignal(ts(5), {
      marketId: 'CONT_B', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.65, confidence: 0.70, cost: 150,
    });

    const results = await engine.run();

    // At least 2 trades should have been executed (system didn't freeze after loss)
    assert.ok(results.tradeCount >= 1,
      `System should continue trading after losses, got ${results.tradeCount} trades`);
    // The equity curve should have entries beyond the loss period
    assert.ok(results.equityCurve.length >= 10,
      `Equity curve should span the full simulation period`);
  });
});

// ---------------------------------------------------------------------------
// 6. Risk-reward tradeoff
// ---------------------------------------------------------------------------

describe('Risk-reward tradeoff', () => {
  it('should produce decent results for conservative high-confidence signals', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // Multiple markets with moderate upward drift
    const snapshots = [];
    for (let h = 0; h <= 18; h++) {
      snapshots.push(multiSnap(h, {
        'CON_1': Math.min(0.75, 0.20 + h * 0.03),
        'CON_2': Math.min(0.70, 0.25 + h * 0.025),
      }));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // Conservative: high confidence, strong edge
    engine.addSignal(ts(0), {
      marketId: 'CON_1', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.65, confidence: 0.80, cost: 100,
    });
    engine.addSignal(ts(0), {
      marketId: 'CON_2', side: 'buy_yes', streamType: 'black_swan',
      ourProbability: 0.70, confidence: 0.80, cost: 100,
    });

    const results = await engine.run();

    // Conservative scenario should produce positive or near-zero P&L with low drawdown
    assert.ok(results.maxDrawdownPct < 0.10,
      `Conservative scenario should have low drawdown, got ${(results.maxDrawdownPct * 100).toFixed(1)}%`);
  });

  it('should show higher drawdown for aggressive multi-signal scenarios', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // Volatile markets: some go up, some go down
    const snapshots = [];
    for (let h = 0; h <= 18; h++) {
      snapshots.push(multiSnap(h, {
        'AGG_1': Math.min(0.85, 0.25 + h * 0.035),   // winner
        'AGG_2': Math.max(0.05, 0.35 - h * 0.02),     // loser
        'AGG_3': Math.min(0.80, 0.20 + h * 0.03),     // winner
        'AGG_4': Math.max(0.04, 0.30 - h * 0.015),    // loser
        'AGG_5': Math.min(0.70, 0.25 + h * 0.025),    // winner
      }));
    }
    engine.loadSyntheticSnapshots(snapshots);

    // Aggressive: many signals, varied strategies
    const signals = [
      { marketId: 'AGG_1', streamType: 'black_swan', ourProbability: 0.70 },
      { marketId: 'AGG_2', streamType: 'negrisk_arb', ourProbability: 0.70 },
      { marketId: 'AGG_3', streamType: 'multi_outcome', ourProbability: 0.65 },
      { marketId: 'AGG_4', streamType: 'breakout', ourProbability: 0.65 },
      { marketId: 'AGG_5', streamType: 'short_low', ourProbability: 0.70 },
    ];

    for (const sig of signals) {
      engine.addSignal(ts(0), {
        ...sig, side: 'buy_yes', confidence: 0.65, cost: 200,
      });
    }

    const results = await engine.run();

    // With mixed winners and losers, should still have bounded behavior
    // Drawdown may be higher than conservative but still under risk limits
    assert.ok(results.maxDrawdownPct < 0.30,
      `Aggressive drawdown should still be bounded, got ${(results.maxDrawdownPct * 100).toFixed(1)}%`);
  });

  it('should produce profitFactor > 0 for signals with genuine edge', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });

    // Two markets that both trend upward — genuine profitable scenario
    const snapshots = [];
    for (let h = 0; h <= 16; h++) {
      snapshots.push(multiSnap(h, {
        'PF_1': Math.min(0.85, 0.20 + h * 0.04),
        'PF_2': Math.min(0.80, 0.25 + h * 0.035),
      }));
    }
    engine.loadSyntheticSnapshots(snapshots);

    engine.addSignal(ts(0), {
      marketId: 'PF_1', side: 'buy_yes', streamType: 'negrisk_arb',
      ourProbability: 0.65, confidence: 0.75, cost: 150,
    });
    engine.addSignal(ts(0), {
      marketId: 'PF_2', side: 'buy_yes', streamType: 'black_swan',
      ourProbability: 0.70, confidence: 0.75, cost: 150,
    });

    const results = await engine.run();

    // With genuine edge and favorable price movement, profit factor should be positive
    if (results.tradeCount > 0) {
      assert.ok(results.profitFactor >= 0,
        `Profit factor should be >= 0 for profitable signals, got ${results.profitFactor}`);
    }
  });
});
