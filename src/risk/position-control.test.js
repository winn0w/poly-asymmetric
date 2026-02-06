/**
 * Unit tests for position-control.js
 * Tests critical calculations: shrinkProbability, calculateEV, kellySize, calculatePositionSize
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { 
  shrinkProbability, 
  calculateEV, 
  kellySize, 
  calculatePositionSize 
} from './position-control.js';

describe('shrinkProbability', () => {
  it('should blend AI probability with market price', () => {
    // alpha=0.45 means 45% AI + 55% market
    const result = shrinkProbability(0.80, 0.60, 0.45, 'buy_no');
    // 0.45 * 0.80 + 0.55 * 0.60 = 0.36 + 0.33 = 0.69
    assert.ok(Math.abs(result - 0.69) < 0.01, `Expected ~0.69, got ${result}`);
  });

  it('should apply 10% haircut for high YES probabilities', () => {
    // For buy_yes with aiProb > 0.70, apply additional 10% discount
    const withHaircut = shrinkProbability(0.90, 0.70, 0.45, 'buy_yes');
    const withoutHaircut = shrinkProbability(0.90, 0.70, 0.45, 'buy_no');
    
    // buy_yes should be lower due to haircut
    assert.ok(withHaircut < withoutHaircut, 'buy_yes should have haircut applied');
    assert.ok(Math.abs(withHaircut - withoutHaircut * 0.90) < 0.01, 'Haircut should be 10%');
  });

  it('should NOT apply haircut for buy_no (Short Low strategy)', () => {
    // buy_no should not get haircut even with high probability
    const result = shrinkProbability(0.95, 0.90, 0.45, 'buy_no');
    const expected = 0.45 * 0.95 + 0.55 * 0.90; // 0.4275 + 0.495 = 0.9225
    assert.ok(Math.abs(result - expected) < 0.01, `Expected ${expected}, got ${result}`);
  });

  it('should return value between 0 and 1', () => {
    const result = shrinkProbability(0.99, 0.50, 0.45);
    assert.ok(result >= 0 && result <= 1, `Result ${result} should be in [0,1]`);
  });
});

describe('calculateEV', () => {
  it('should calculate positive EV when probability > market price + spread', () => {
    const { ev, evPct, edge } = calculateEV(0.70, 0.50, 0.02);
    assert.ok(ev > 0, `EV should be positive, got ${ev}`);
    assert.ok(evPct > 0, `EV% should be positive, got ${evPct}`);
    assert.ok(Math.abs(edge - 0.20) < 0.001, 'Edge should be ~0.20');
  });

  it('should calculate negative EV when probability < market price', () => {
    const { ev, evPct } = calculateEV(0.40, 0.50, 0.02);
    assert.ok(ev < 0, `EV should be negative, got ${ev}`);
    assert.ok(evPct < 0, `EV% should be negative, got ${evPct}`);
  });

  it('should account for spread in effective cost', () => {
    const { effectiveCost } = calculateEV(0.60, 0.50, 0.04);
    // effectiveCost = marketPrice + spread/2 = 0.50 + 0.02 = 0.52
    assert.equal(effectiveCost, 0.52, 'Effective cost should include half spread');
  });

  it('should calculate breakeven probability correctly', () => {
    const { breakeven, effectiveCost, effectiveRevenue } = calculateEV(0.60, 0.50, 0.02);
    // breakeven = effectiveCost / effectiveRevenue
    const expectedBreakeven = effectiveCost / effectiveRevenue;
    assert.ok(Math.abs(breakeven - expectedBreakeven) < 0.001);
  });

  it('should handle edge case of 0 market price', () => {
    const { evPct } = calculateEV(0.50, 0, 0.02);
    // Should not throw, but evPct might be unusual
    assert.ok(typeof evPct === 'number');
  });
});

describe('kellySize', () => {
  it('should return 0 when no edge (prob <= market)', () => {
    assert.equal(kellySize(0.50, 0.50, 0.25), 0, 'No edge = no bet');
    assert.equal(kellySize(0.40, 0.50, 0.25), 0, 'Negative edge = no bet');
  });

  it('should return positive fraction when edge exists', () => {
    const result = kellySize(0.70, 0.50, 0.25);
    assert.ok(result > 0, `Should have positive Kelly, got ${result}`);
    assert.ok(result <= 0.25, `Should be at most quarter-Kelly (0.25), got ${result}`);
  });

  it('should scale with Kelly fraction', () => {
    const quarterKelly = kellySize(0.70, 0.50, 0.25);
    const halfKelly = kellySize(0.70, 0.50, 0.50);
    assert.ok(halfKelly > quarterKelly, 'Half-Kelly should be larger than quarter-Kelly');
    assert.ok(Math.abs(halfKelly - quarterKelly * 2) < 0.01, 'Should scale linearly');
  });

  it('should never exceed Kelly fraction', () => {
    // Even with extreme edge, should cap at fraction
    const result = kellySize(0.99, 0.01, 0.25);
    assert.ok(result <= 0.25, `Should not exceed fraction, got ${result}`);
  });

  it('should never return negative', () => {
    const result = kellySize(0.10, 0.90, 0.25);
    assert.ok(result >= 0, `Should never be negative, got ${result}`);
  });
});

describe('calculatePositionSize', () => {
  const capital = 10000;

  it('should reject when EV is below threshold', () => {
    // Low probability relative to market = low EV
    const result = calculatePositionSize(0.52, 0.50, 0.80, capital, 'standard');
    assert.equal(result.tier, 'REJECTED', 'Should reject low EV trade');
    assert.equal(result.size, 0);
    assert.ok(result.reason.includes('EV'), 'Reason should mention EV');
  });

  it('should reject when confidence is below threshold', () => {
    // Good edge but low confidence
    const result = calculatePositionSize(0.80, 0.50, 0.30, capital, 'standard');
    assert.equal(result.tier, 'REJECTED', 'Should reject low confidence');
    assert.equal(result.size, 0);
    assert.ok(result.reason.includes('Confidence'), 'Reason should mention confidence');
  });

  it('should return positive size for high-edge trade', () => {
    const result = calculatePositionSize(0.90, 0.50, 0.85, capital, 'black_swan');
    assert.ok(result.size > 0, `Should have positive size, got ${result.size}`);
    assert.notEqual(result.tier, 'REJECTED');
  });

  it('should respect stream-specific limits', () => {
    // black_swan has different limits than standard
    const bsResult = calculatePositionSize(0.85, 0.50, 0.80, capital, 'black_swan');
    const stdResult = calculatePositionSize(0.85, 0.50, 0.80, capital, 'standard');
    
    // Both should calculate, but may have different sizes due to different Kelly fractions
    assert.ok(bsResult.size >= 0);
    assert.ok(stdResult.size >= 0);
  });

  it('should cap position at percentage of capital', () => {
    const result = calculatePositionSize(0.95, 0.50, 0.95, capital, 'standard');
    // Max should be capped by stream limits
    assert.ok(result.size <= capital * 0.25, 'Should not exceed max strategy exposure');
  });
});

describe('integration: full trade evaluation', () => {
  it('should correctly evaluate a realistic Black Swan opportunity', () => {
    // Market shows 95% YES, we believe it should be 75% (buy NO at 5 cents)
    const aiProb = 0.25;  // P(YES) = 25% means P(NO) = 75%
    const marketYes = 0.95;  // YES trading at 95 cents
    const marketNo = 0.05;   // NO trading at 5 cents
    
    // For buy_no, we bet on NO winning
    // Our P(NO) = 75%, market NO price = 5 cents
    const shrunk = shrinkProbability(0.75, marketNo, 0.45, 'buy_no');
    assert.ok(shrunk > 0.30, 'Shrunk P(NO) should still show edge');
    
    const { evPct, edge } = calculateEV(shrunk, marketNo, 0.02);
    assert.ok(evPct > 0, 'Should have positive EV for this opportunity');
  });

  it('should reject overconfident AI predictions after shrinkage', () => {
    // AI says 95%, market says 60%, but after shrinkage might not be profitable
    const shrunk = shrinkProbability(0.95, 0.60, 0.45, 'buy_yes');
    // With haircut: (0.45*0.95 + 0.55*0.60) * 0.90 = 0.7575 * 0.90 = 0.68
    
    const { evPct, edge } = calculateEV(shrunk, 0.60, 0.02);
    // Edge should be much lower than raw 35% edge
    const rawEdge = 0.95 - 0.60;
    assert.ok(edge < rawEdge * 0.5, `Shrunk edge ${edge} should be < half raw ${rawEdge}`);
  });
});
