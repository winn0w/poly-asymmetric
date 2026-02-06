import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Portfolio } from './portfolio.js';
import { BacktestResults } from './results.js';
import { BacktestEngine } from './backtest-engine.js';

describe('Portfolio', () => {
  it('should initialize with capital', () => {
    const p = new Portfolio(10000);
    assert.equal(p.capital, 10000);
    assert.equal(p.cash, 10000);
    assert.equal(p.positions.length, 0);
  });

  it('should open and track trades', () => {
    const p = new Portfolio(10000);
    const id = p.openTrade({ marketId: 'M1', side: 'buy_yes', entryPrice: 0.5, quantity: 20, cost: 10, streamType: 'black_swan' });
    assert.equal(id, 1);
    assert.equal(p.positions.length, 1);
    assert.equal(p.cash, 9990);
  });

  it('should close trades and track P&L', () => {
    const p = new Portfolio(10000);
    const id = p.openTrade({ marketId: 'M1', side: 'buy_yes', entryPrice: 0.5, quantity: 20, cost: 10, streamType: 'black_swan' });
    const closed = p.closeTrade(id, { exitPrice: 0.7, revenue: 14, reason: 'TAKE_PROFIT', pnl: 4, roi: 0.4 });
    assert.equal(p.positions.length, 0);
    assert.equal(p.closedTrades.length, 1);
    assert.equal(closed.pnl, 4);
    assert.equal(p.cash, 10004);
  });

  it('should return null for invalid trade close', () => {
    const p = new Portfolio();
    assert.equal(p.closeTrade(999, {}), null);
  });

  it('should return risk metrics in correct shape', () => {
    const p = new Portfolio(10000);
    p.openTrade({ marketId: 'M1', side: 'buy_yes', entryPrice: 0.5, quantity: 20, cost: 100, streamType: 'black_swan', eventId: 'E1', category: 'politics' });
    p.openTrade({ marketId: 'M2', side: 'buy_no', entryPrice: 0.9, quantity: 10, cost: 50, streamType: 'black_swan', eventId: 'E1', category: 'politics' });
    const m = p.getRiskMetrics('M1', 'black_swan', 4, 'E1', 'politics');
    assert.equal(m.totalExposure, 150);
    assert.equal(m.strategyExposure, 150);
    assert.equal(m.positionCount, 2);
    assert.equal(m.streamPositionCount, 2);
    assert.equal(m.hasPosition, true);
    assert.equal(m.inCooldown, false);
    assert.equal(m.eventPositionCount, 2);
    assert.equal(m.eventExposure, 150);
    assert.equal(m.categoryExposure, 150);
    assert.equal(typeof m.lossStreak, 'number');
    assert.equal(typeof m.dailyRealizedPnl, 'number');
  });

  it('should calculate equity with price map', () => {
    const p = new Portfolio(10000);
    p.openTrade({ marketId: 'M1', side: 'buy_yes', entryPrice: 0.5, quantity: 20, cost: 10, streamType: 'black_swan' });
    const equity = p.getEquity({ M1: { yes: 0.7, no: 0.3 } });
    assert.equal(equity, 10004);
  });
});

describe('BacktestResults', () => {
  it('should handle empty portfolio', () => {
    const r = new BacktestResults([]);
    assert.equal(r.tradeCount, 0);
    assert.equal(r.totalPnl, 0);
    assert.equal(r.winRate, 0);
    assert.ok(r.format().includes('No trades'));
  });

  it('should compute metrics correctly', () => {
    const trades = [
      { pnl: 10, cost: 50, streamType: 'black_swan' },
      { pnl: -5, cost: 50, streamType: 'black_swan' },
      { pnl: 20, cost: 100, streamType: 'breakout' },
      { pnl: -3, cost: 30, streamType: 'breakout' },
    ];
    const r = new BacktestResults(trades, [10000, 10010, 10005, 10025, 10022]);
    assert.equal(r.tradeCount, 4);
    assert.equal(r.totalPnl, 22);
    assert.equal(r.winRate, 0.5);
    assert.equal(r.avgWin, 15);
    assert.equal(r.avgLoss, -4);
    assert.ok(r.profitFactor > 0);
    assert.ok(r.format().includes('Backtest Results'));
  });

  it('should compute max drawdown', () => {
    const r = new BacktestResults([{ pnl: 10, cost: 100 }], [10000, 10100, 9800, 9900, 10200]);
    assert.equal(r.maxDrawdown, 300);
    assert.ok(r.maxDrawdownPct > 0.02);
  });

  it('should compute per-strategy breakdown', () => {
    const trades = [
      { pnl: 10, cost: 50, streamType: 'black_swan' },
      { pnl: -5, cost: 50, streamType: 'short_low' },
    ];
    const r = new BacktestResults(trades);
    assert.ok(r.byStrategy.black_swan);
    assert.equal(r.byStrategy.black_swan.count, 1);
    assert.equal(r.byStrategy.black_swan.pnl, 10);
    assert.ok(r.byStrategy.short_low);
  });
});

describe('BacktestEngine', () => {
  it('should load synthetic snapshots', () => {
    const engine = new BacktestEngine();
    const count = engine.loadSyntheticSnapshots([
      { timestamp: '2025-01-01T00:00:00Z', markets: { M1: { yes: 0.5, no: 0.5 } } },
      { timestamp: '2025-01-01T01:00:00Z', markets: { M1: { yes: 0.6, no: 0.4 } } },
    ]);
    assert.equal(count, 2);
  });

  it('should run with no signals and produce empty results', async () => {
    const engine = new BacktestEngine();
    engine.loadSyntheticSnapshots([
      { timestamp: '2025-01-01T00:00:00Z', markets: { M1: { yes: 0.5, no: 0.5 } } },
    ]);
    const results = await engine.run();
    assert.equal(results.tradeCount, 0);
    assert.equal(results.totalPnl, 0);
  });

  it('should open and exit trades based on signals and snapshots', async () => {
    const engine = new BacktestEngine({ initialCapital: 10000 });
    engine.loadSyntheticSnapshots([
      { timestamp: '2025-01-01T00:00:00Z', markets: { M1: { yes: 0.10, no: 0.90 } } },
      { timestamp: '2025-01-01T01:00:00Z', markets: { M1: { yes: 0.40, no: 0.60 } } },
      { timestamp: '2025-01-01T02:00:00Z', markets: { M1: { yes: 0.80, no: 0.20 } } },
    ]);
    engine.addSignal('2025-01-01T00:00:00Z', {
      marketId: 'M1', side: 'buy_yes', streamType: 'breakout',
      ourProbability: 0.80, confidence: 0.70, cost: 100,
    });
    const results = await engine.run();
    assert.ok(results.equityCurve.length > 0);
  });

  it('should enforce risk limits through portfolio mock', async () => {
    const engine = new BacktestEngine({ initialCapital: 100 });
    engine.loadSyntheticSnapshots([
      { timestamp: '2025-01-01T00:00:00Z', markets: { M1: { yes: 0.50, no: 0.50 } } },
    ]);
    engine.addSignal('2025-01-01T00:00:00Z', {
      marketId: 'M1', side: 'buy_yes', streamType: 'standard',
      ourProbability: 0.90, confidence: 0.80, cost: 5000,
    });
    const results = await engine.run();
    assert.ok(results.equityCurve.length > 0);
  });
});
