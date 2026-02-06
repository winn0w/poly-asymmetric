/**
 * Unit tests for slippage.js
 * Tests slippage calculation: orderbook walk, heuristic estimation,
 * acceptability checks, position adjustments, net edge after slippage.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateEffectivePrice,
  estimateSlippage,
  isSlippageAcceptable,
  getSlippageAdjustment,
  calculateNetEdge,
} from './slippage.js';

describe('calculateEffectivePrice', () => {
  it('should fill entirely at one level with zero slippage', () => {
    /** Single level, order fits completely -> avgPrice = level price */
    const levels = [{ price: 0.50, size: 1000 }];
    const result = calculateEffectivePrice(levels, 100);

    assert.ok(result !== null);
    assert.ok(Math.abs(result.avgPrice - 0.50) < 0.001, `avgPrice should be 0.50, got ${result.avgPrice}`);
    assert.ok(Math.abs(result.slippage) < 0.001, `slippage should be ~0, got ${result.slippage}`);
    assert.ok(Math.abs(result.filled - 100) < 0.01, `filled should be 100, got ${result.filled}`);
    assert.ok(result.unfilled < 0.01, `unfilled should be ~0, got ${result.unfilled}`);
  });

  it('should walk through multiple levels with increasing prices', () => {
    /** Three levels, order spans first two -> weighted average price */
    const levels = [
      { price: 0.50, size: 100 },  // $50 worth
      { price: 0.55, size: 100 },  // $55 worth
      { price: 0.60, size: 100 },  // $60 worth
    ];
    // Order $80: fills $50 at 0.50 (100 shares), $30 at 0.55 (54.5 shares)
    const result = calculateEffectivePrice(levels, 80);

    assert.ok(result !== null);
    assert.ok(result.avgPrice > 0.50, 'avg price should be above best price');
    assert.ok(result.avgPrice < 0.55, 'avg price should be below second level');
    assert.ok(result.slippage > 0, 'slippage should be positive when walking levels');
    assert.ok(Math.abs(result.filled - 80) < 0.01, `filled should be ~80, got ${result.filled}`);
  });

  it('should report unfilled amount when orderbook is thin', () => {
    /** Order larger than all available liquidity */
    const levels = [
      { price: 0.50, size: 100 },  // $50 worth
      { price: 0.55, size: 50 },   // $27.50 worth
    ];
    // Order $100, only $77.50 available
    const result = calculateEffectivePrice(levels, 100);

    assert.ok(result !== null);
    assert.ok(result.unfilled > 20, `Should have significant unfilled, got ${result.unfilled}`);
    assert.ok(result.filled < 80, `filled should be < 80, got ${result.filled}`);
  });

  it('should return null for empty levels', () => {
    assert.equal(calculateEffectivePrice([], 100), null);
  });

  it('should return null for null levels', () => {
    assert.equal(calculateEffectivePrice(null, 100), null);
  });

  it('should return null for zero size', () => {
    const levels = [{ price: 0.50, size: 100 }];
    assert.equal(calculateEffectivePrice(levels, 0), null);
  });

  it('should return null for negative size', () => {
    const levels = [{ price: 0.50, size: 100 }];
    assert.equal(calculateEffectivePrice(levels, -10), null);
  });

  it('should skip levels with zero price or zero size', () => {
    /** Invalid level data should be skipped, not crash */
    const levels = [
      { price: 0, size: 100 },     // skip: price=0
      { price: 0.50, size: 0 },    // skip: size=0
      { price: 0.55, size: 100 },  // valid
    ];
    const result = calculateEffectivePrice(levels, 50);

    assert.ok(result !== null);
    assert.ok(Math.abs(result.avgPrice - 0.55) < 0.001,
      `Should use only valid level at 0.55, got ${result.avgPrice}`);
  });

  it('should calculate correct shares', () => {
    /** shares = totalCost / avgPrice */
    const levels = [{ price: 0.25, size: 1000 }];
    const result = calculateEffectivePrice(levels, 50);

    assert.ok(result !== null);
    // 50 / 0.25 = 200 shares
    assert.ok(Math.abs(result.shares - 200) < 0.01, `Should get 200 shares, got ${result.shares}`);
  });
});

describe('estimateSlippage', () => {
  it('should estimate low slippage for small order on high liquidity', () => {
    /** $100 on $20k liquidity -> sqrt(0.005) * 0.1 ≈ 0.7% */
    const slippage = estimateSlippage(20000, 100);
    assert.ok(slippage > 0, 'Should be positive');
    assert.ok(slippage < 0.02, `Small order should have low slippage, got ${slippage}`);
  });

  it('should estimate higher slippage for large order on small liquidity', () => {
    /** $100 on $5k liquidity -> sqrt(0.02) * 0.1 ≈ 1.4% */
    const slippage = estimateSlippage(5000, 100);
    assert.ok(slippage > 0.01, `Should have moderate slippage, got ${slippage}`);
  });

  it('should return higher slippage for larger orders', () => {
    const small = estimateSlippage(20000, 50);
    const large = estimateSlippage(20000, 500);
    assert.ok(large > small, `Large order (${large}) should slip more than small (${small})`);
  });

  it('should return 1 (max) for zero liquidity', () => {
    const slippage = estimateSlippage(0, 100);
    assert.equal(slippage, 1, 'Zero liquidity should return max slippage');
  });

  it('should return 1 for negative liquidity', () => {
    const slippage = estimateSlippage(-100, 100);
    assert.equal(slippage, 1, 'Negative liquidity should return max slippage');
  });

  it('should return 1 for null/undefined liquidity', () => {
    assert.equal(estimateSlippage(null, 100), 1);
    assert.equal(estimateSlippage(undefined, 100), 1);
  });

  it('should cap slippage at 0.5', () => {
    /** Even extreme ratio should cap at 50% */
    const slippage = estimateSlippage(1, 10000);
    assert.ok(slippage <= 0.5, `Should cap at 0.5, got ${slippage}`);
  });
});

describe('isSlippageAcceptable', () => {
  it('should accept slippage below default threshold (5%)', () => {
    assert.equal(isSlippageAcceptable(0.01), true);
    assert.equal(isSlippageAcceptable(0.04), true);
  });

  it('should reject slippage above default threshold', () => {
    assert.equal(isSlippageAcceptable(0.06), false);
    assert.equal(isSlippageAcceptable(0.10), false);
  });

  it('should accept at exactly the threshold boundary', () => {
    /** < maxSlippage, not <= */
    assert.equal(isSlippageAcceptable(0.05), false, 'Exactly at threshold should be rejected (< not <=)');
  });

  it('should respect custom threshold', () => {
    assert.equal(isSlippageAcceptable(0.03, 0.02), false, 'Should fail strict threshold');
    assert.equal(isSlippageAcceptable(0.03, 0.10), true, 'Should pass lenient threshold');
  });
});

describe('getSlippageAdjustment', () => {
  it('should return 0 for critical slippage (>= 10%)', () => {
    assert.equal(getSlippageAdjustment(0.10), 0);
    assert.equal(getSlippageAdjustment(0.15), 0);
    assert.equal(getSlippageAdjustment(0.50), 0);
  });

  it('should return 0.5 for high slippage (5%-10%)', () => {
    assert.equal(getSlippageAdjustment(0.05), 0.5);
    assert.equal(getSlippageAdjustment(0.07), 0.5);
    assert.equal(getSlippageAdjustment(0.099), 0.5);
  });

  it('should return 0.75 for medium slippage (3%-5%)', () => {
    assert.equal(getSlippageAdjustment(0.03), 0.75);
    assert.equal(getSlippageAdjustment(0.04), 0.75);
    assert.equal(getSlippageAdjustment(0.049), 0.75);
  });

  it('should return 1.0 for low slippage (< 3%)', () => {
    assert.equal(getSlippageAdjustment(0.01), 1.0);
    assert.equal(getSlippageAdjustment(0.02), 1.0);
    assert.equal(getSlippageAdjustment(0.029), 1.0);
    assert.equal(getSlippageAdjustment(0), 1.0);
  });
});

describe('calculateNetEdge', () => {
  it('should subtract round-trip slippage from gross edge', () => {
    /** Net = gross - 2*slippage (entry + exit) */
    const net = calculateNetEdge(0.10, 0.02);
    // 0.10 - 2*0.02 = 0.06
    assert.ok(Math.abs(net - 0.06) < 0.001, `Net edge should be 0.06, got ${net}`);
  });

  it('should return 0 when slippage eats all edge', () => {
    /** Slippage >= gross/2 means no profit */
    const net = calculateNetEdge(0.04, 0.02);
    // 0.04 - 2*0.02 = 0.00
    assert.ok(Math.abs(net) < 0.001, `Should be ~0, got ${net}`);
  });

  it('should clamp to 0 when slippage exceeds edge', () => {
    /** Net edge should never be negative */
    const net = calculateNetEdge(0.02, 0.03);
    // 0.02 - 2*0.03 = -0.04, clamped to 0
    assert.equal(net, 0, `Should be clamped to 0, got ${net}`);
  });

  it('should return full edge when slippage is 0', () => {
    const net = calculateNetEdge(0.15, 0);
    assert.ok(Math.abs(net - 0.15) < 0.001, `Should return full edge, got ${net}`);
  });

  it('should handle large edge with small slippage', () => {
    const net = calculateNetEdge(0.30, 0.005);
    // 0.30 - 0.01 = 0.29
    assert.ok(Math.abs(net - 0.29) < 0.001, `Should be 0.29, got ${net}`);
  });
});
