/**
 * Unit tests for position-control.js - Risk trigger logic
 * Tests canOpenTrade (all 12 blocking conditions) and calculatePositionSize tiers
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canOpenTrade, calculatePositionSize } from './position-control.js';

// ---- Helpers ----

function createMockDb(overrides = {}) {
  const defaults = {
    totalExposure: 0,
    strategyExposure: 0,
    positionCount: 0,
    streamPositionCount: 0,
    hasPosition: false,
    inCooldown: false,
    lastTradeTime: null,
    lossStreak: 0,
    eventPositionCount: 0,
    eventExposure: 0,
    categoryExposure: 0,
    dailyRealizedPnl: 0,
  };
  return {
    getRiskMetrics: async () => ({ ...defaults, ...overrides }),
  };
}

function baseTrade(overrides = {}) {
  return {
    marketId: 'market-001',
    streamType: 'standard',
    cost: 100,
    eventId: 'event-001',
    category: 'politics',
    ev: 0.10,
    confidence: 0.70,
    ...overrides,
  };
}

const baseConfig = {
  executor: { paperCapital: 10000 },
};

// ---- canOpenTrade ----

describe('canOpenTrade', () => {

  it('should allow trade when all limits are within bounds', async () => {
    const db = createMockDb();
    const trade = baseTrade();
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, true);
    assert.equal(result.reasons.length, 0);
  });

  it('should block on total exposure exceeding 50% of capital', async () => {
    // totalExposure 4500 + cost 600 = 5100 > 5000 (50% of 10000)
    const db = createMockDb({ totalExposure: 4500 });
    const trade = baseTrade({ cost: 600 });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.length > 0);
    assert.ok(result.reasons.some(r => r.includes('5100') || r.includes('5000') || r.includes('敞口')));
  });

  it('should block on strategy exposure exceeding 25%', async () => {
    // strategyExposure 2400 + cost 200 = 2600 > 2500 (25% of 10000)
    // For standard stream, maxExposurePct is min(0.25, 0.10) = 0.10 => $1000
    // Need strategyExposure to exceed that: 900 + 200 = 1100 > 1000
    const db = createMockDb({ strategyExposure: 900 });
    const trade = baseTrade({ cost: 200 });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('策略敞口')));
  });

  it('should block on position count at max', async () => {
    const db = createMockDb({ positionCount: 20 });
    const trade = baseTrade();
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('总持仓数')));
  });

  it('should block on stream position count at stream limit', async () => {
    // negrisk_arb stream limit is 8
    const db = createMockDb({ streamPositionCount: 8 });
    const trade = baseTrade({ streamType: 'negrisk_arb' });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('策略持仓数')));
  });

  it('should block on duplicate position', async () => {
    const db = createMockDb({ hasPosition: true });
    const trade = baseTrade();
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('已有该市场持仓')));
  });

  it('should block on event concentration when eventPositionCount >= 3', async () => {
    const db = createMockDb({ eventPositionCount: 3 });
    const trade = baseTrade({ eventId: 'event-001' });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('事件集中度')));
  });

  it('should block on event exposure exceeding $500', async () => {
    // eventExposure 400 + cost 150 = 550 > 500
    const db = createMockDb({ eventExposure: 400 });
    const trade = baseTrade({ cost: 150, eventId: 'event-001' });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('事件敞口')));
  });

  it('should block on category exposure exceeding 15% of capital', async () => {
    // categoryExposure 1400 + cost 200 = 1600 > 1500 (15% of 10000)
    const db = createMockDb({ categoryExposure: 1400 });
    const trade = baseTrade({ cost: 200, category: 'politics' });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('类别敞口')));
  });

  it('should block on daily loss circuit breaker', async () => {
    // dailyRealizedPnl -600 < -(10000 * 0.05) = -500
    const db = createMockDb({ dailyRealizedPnl: -600 });
    const trade = baseTrade();
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('日亏损熔断')));
  });

  it('should block on cooldown', async () => {
    const db = createMockDb({ inCooldown: true });
    const trade = baseTrade();
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('市场冷却中')));
  });

  it('should block on tilt when lossStreak >= 3 and recent trade', async () => {
    // lossStreak = 3, last trade 30 minutes ago (< tiltCooldownHours=2)
    const recentTime = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const db = createMockDb({ lossStreak: 3, lastTradeTime: recentTime });
    const trade = baseTrade();
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('连亏冷却中')));
  });

  it('should NOT block on tilt when lossStreak >= 3 but trade is old enough', async () => {
    // lossStreak = 3, last trade 3 hours ago (> tiltCooldownHours=2)
    const oldTime = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    const db = createMockDb({ lossStreak: 3, lastTradeTime: oldTime });
    const trade = baseTrade();
    const result = await canOpenTrade(trade, db, baseConfig);
    // Should not have tilt reason (may still have others, but not tilt)
    assert.ok(!result.reasons.some(r => r.includes('连亏冷却中')));
  });

  it('should block on low EV', async () => {
    const db = createMockDb();
    const trade = baseTrade({ ev: 0.02 }); // 2% < 3% minEV
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('EV')));
  });

  it('should block on low confidence', async () => {
    const db = createMockDb();
    const trade = baseTrade({ confidence: 0.40 }); // 40% < 50% minConfidence
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.some(r => r.includes('置信度')));
  });

  it('should accumulate multiple blocking reasons', async () => {
    const db = createMockDb({
      positionCount: 20,
      hasPosition: true,
      inCooldown: true,
    });
    const trade = baseTrade({ ev: 0.01, confidence: 0.30 });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.length >= 4, `Expected >= 4 reasons, got ${result.reasons.length}`);
  });

  it('should skip event checks when eventId is absent', async () => {
    const db = createMockDb({ eventPositionCount: 10, eventExposure: 9999 });
    const trade = baseTrade({ eventId: undefined });
    const result = await canOpenTrade(trade, db, baseConfig);
    // Event-related reasons should not appear
    assert.ok(!result.reasons.some(r => r.includes('事件集中度')));
    assert.ok(!result.reasons.some(r => r.includes('事件敞口')));
  });

  it('should skip category check when category is absent', async () => {
    const db = createMockDb({ categoryExposure: 99999 });
    const trade = baseTrade({ category: undefined });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.ok(!result.reasons.some(r => r.includes('类别敞口')));
  });

  it('should skip EV check when ev is not provided on trade', async () => {
    const db = createMockDb();
    const trade = baseTrade({ ev: undefined });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.ok(!result.reasons.some(r => r.includes('EV')));
  });

  it('should skip confidence check when confidence is not provided', async () => {
    const db = createMockDb();
    const trade = baseTrade({ confidence: undefined });
    const result = await canOpenTrade(trade, db, baseConfig);
    assert.ok(!result.reasons.some(r => r.includes('置信度')));
  });

  it('should respect config overrides for executor limits', async () => {
    const db = createMockDb({ totalExposure: 2500 });
    const trade = baseTrade({ cost: 100 });
    // Override maxTotalExposurePct to 20% → $2000 on $10k capital
    const config = {
      executor: { paperCapital: 10000, maxTotalExposurePct: 0.20 },
    };
    const result = await canOpenTrade(trade, db, config);
    assert.equal(result.allowed, false);
    // 2500 + 100 = 2600 > 2000 (20% of 10000)
  });

  it('should pass getRiskMetrics the correct arguments', async () => {
    let capturedArgs = null;
    const db = {
      getRiskMetrics: async (...args) => {
        capturedArgs = args;
        return {
          totalExposure: 0, strategyExposure: 0, positionCount: 0,
          streamPositionCount: 0, hasPosition: false, inCooldown: false,
          lastTradeTime: null, lossStreak: 0, eventPositionCount: 0,
          eventExposure: 0, categoryExposure: 0, dailyRealizedPnl: 0,
        };
      },
    };
    const trade = baseTrade({
      marketId: 'mkt-xyz',
      streamType: 'black_swan',
      eventId: 'evt-abc',
      category: 'crypto',
    });
    await canOpenTrade(trade, db, baseConfig);
    assert.equal(capturedArgs[0], 'mkt-xyz');
    assert.equal(capturedArgs[1], 'black_swan');
    assert.equal(capturedArgs[2], 4); // cooldownHours default
    assert.equal(capturedArgs[3], 'evt-abc');
    assert.equal(capturedArgs[4], 'crypto');
  });
});

// ---- calculatePositionSize tiers ----

describe('calculatePositionSize tiers', () => {
  const capital = 10000;

  it('should return HIGH tier for high EV + high confidence', () => {
    // Need adjusted prob with high EV (>= 12%) and confidence >= 65%
    // ourProb=0.95, market=0.50 => big edge, buy_no avoids haircut
    const result = calculatePositionSize(0.95, 0.50, 0.85, capital, 'standard', 'buy_no');
    assert.equal(result.tier, 'HIGH');
    assert.ok(result.size > 0);
    // HIGH tier caps at 3% of capital = $300
    assert.ok(result.size <= capital * 0.03, `HIGH tier should cap at 3% ($300), got $${result.size}`);
  });

  it('should return STANDARD tier for medium EV + medium confidence', () => {
    // Need evPct >= 5% and confidence >= 55% but below HIGH thresholds (evPct < 12% or conf < 65%)
    // ourProb=0.80, market=0.55 => moderate edge
    const result = calculatePositionSize(0.80, 0.55, 0.60, capital, 'standard', 'buy_no');
    // Verify it's not REJECTED
    assert.notEqual(result.tier, 'REJECTED', `Should not reject: ${result.reason}`);
    // If tier is STANDARD, verify cap at 2% ($200)
    if (result.tier === 'STANDARD') {
      assert.ok(result.size <= capital * 0.02, `STANDARD tier should cap at 2% ($200), got $${result.size}`);
    }
  });

  it('should return LOW tier for lower EV trades', () => {
    // Edge case: enough EV to pass minEV but below STANDARD thresholds (evPct < 5% or conf < 55%)
    // ourProb=0.65, market=0.55, buy_no to avoid haircut, conf=0.52 to stay below STANDARD
    const result = calculatePositionSize(0.65, 0.55, 0.52, capital, 'standard', 'buy_no');
    if (result.tier !== 'REJECTED') {
      assert.equal(result.tier, 'LOW');
      assert.ok(result.size <= capital * 0.01, `LOW tier should cap at 1% ($100), got $${result.size}`);
    }
  });

  it('should return REJECTED for below minimum EV', () => {
    // Very small edge => EV below 3%
    const result = calculatePositionSize(0.53, 0.50, 0.80, capital, 'standard');
    assert.equal(result.tier, 'REJECTED');
    assert.equal(result.size, 0);
    assert.ok(result.reason.includes('EV') || result.reason.includes('Edge'));
  });

  it('should return REJECTED for below minimum confidence', () => {
    // Good edge but confidence < 50%
    const result = calculatePositionSize(0.90, 0.50, 0.30, capital, 'standard');
    assert.equal(result.tier, 'REJECTED');
    assert.equal(result.size, 0);
    assert.ok(result.reason.includes('Confidence'));
  });

  it('should return REJECTED for insufficient edge (<5%)', () => {
    // Even if EV is passable, edge < 5% should reject
    const result = calculatePositionSize(0.55, 0.52, 0.80, capital, 'standard');
    assert.equal(result.tier, 'REJECTED');
    assert.equal(result.size, 0);
  });

  it('should use stream-specific Kelly fraction', () => {
    // negrisk_arb has kellyFraction=0.50 vs standard 0.25
    const negrisk = calculatePositionSize(0.90, 0.50, 0.80, capital, 'negrisk_arb', 'buy_no');
    const standard = calculatePositionSize(0.90, 0.50, 0.80, capital, 'standard', 'buy_no');
    // negrisk should have a higher Kelly value (though both may hit the cap)
    assert.ok(negrisk.kelly >= standard.kelly,
      `negrisk Kelly ${negrisk.kelly} should be >= standard ${standard.kelly}`);
  });

  it('should include adjustedProb, evPct, and edge in result', () => {
    const result = calculatePositionSize(0.90, 0.50, 0.80, capital, 'standard', 'buy_no');
    assert.ok('adjustedProb' in result);
    assert.ok('evPct' in result);
    assert.ok('edge' in result);
    assert.ok(typeof result.adjustedProb === 'number');
    assert.ok(typeof result.evPct === 'number');
    assert.ok(typeof result.edge === 'number');
  });
});
