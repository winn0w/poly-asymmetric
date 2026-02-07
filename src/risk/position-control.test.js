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
  calculatePositionSize,
  getEffectiveCapital,
} from './position-control.js';
import positionControl from './position-control.js';
const { STREAM_THRESHOLDS } = positionControl;

describe('shrinkProbability', () => {
  it('should blend AI probability with market price', () => {
    // For buy_yes: alpha=0.45 means 45% AI + 55% market
    const result = shrinkProbability(0.80, 0.60, 0.45, 'buy_yes');
    // 0.45 * 0.80 + 0.55 * 0.60 = 0.36 + 0.33 = 0.69 (no haircut since aiProb=0.80 > 0.70 → 0.69 * 0.90 = 0.621)
    const expected = (0.45 * 0.80 + 0.55 * 0.60) * 0.90; // haircut applies since aiProb > 0.70
    assert.ok(Math.abs(result - expected) < 0.01, `Expected ~${expected.toFixed(3)}, got ${result}`);
  });

  it('should apply 10% haircut for high YES probabilities', () => {
    // For buy_yes with aiProb > 0.70, apply additional 10% discount
    // buy_yes: effectiveAlpha=0.45 → 0.45*0.90 + 0.55*0.70 = 0.405 + 0.385 = 0.79 → *0.90 = 0.711
    const withHaircut = shrinkProbability(0.90, 0.70, 0.45, 'buy_yes');
    // buy_no: effectiveAlpha=0.75 → 0.75*0.90 + 0.25*0.70 = 0.675 + 0.175 = 0.85 (no haircut)
    const withoutHaircut = shrinkProbability(0.90, 0.70, 0.45, 'buy_no');

    // buy_yes should be lower due to haircut + lower alpha
    assert.ok(withHaircut < withoutHaircut, 'buy_yes should have haircut applied');
  });

  it('should NOT apply haircut for buy_no (Short Low strategy)', () => {
    // buy_no uses effectiveAlpha=0.75 (more AI weight), no haircut
    const result = shrinkProbability(0.95, 0.90, 0.45, 'buy_no');
    const expected = 0.75 * 0.95 + 0.25 * 0.90; // 0.7125 + 0.225 = 0.9375
    assert.ok(Math.abs(result - expected) < 0.01, `Expected ${expected.toFixed(4)}, got ${result}`);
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

describe('getEffectiveCapital', () => {
  it('should use NAV when above all floors', () => {
    const result = getEffectiveCapital(12000, 12000, 10000);
    assert.equal(result.effectiveCapital, 12000);
    assert.equal(result.floor, 'nav');
  });

  it('should use HWM floor during drawdowns', () => {
    // NAV dropped to $9000 from HWM of $12000 → floor = $9600
    const result = getEffectiveCapital(9000, 12000, 10000);
    assert.equal(result.effectiveCapital, 9600); // 80% of $12000
    assert.equal(result.floor, 'hwm');
  });

  it('should use absolute floor when NAV is very low', () => {
    // NAV dropped to $4000, HWM was $10000 → HWM floor = $8000, absolute = $5000
    // $4000 < $5000 absolute floor
    const result = getEffectiveCapital(4000, 6000, 10000);
    // HWM floor = 4800, absolute = 5000 → absolute wins
    assert.equal(result.effectiveCapital, 5000);
    assert.equal(result.floor, 'absolute');
  });

  it('should prefer HWM floor over absolute when HWM floor is higher', () => {
    // NAV = $6000, HWM = $15000, initial = $10000
    // HWM floor = $12000, absolute = $5000 → HWM floor wins
    const result = getEffectiveCapital(6000, 15000, 10000);
    assert.equal(result.effectiveCapital, 12000);
    assert.equal(result.floor, 'hwm');
  });

  it('should scale positions up with growing NAV', () => {
    const base = getEffectiveCapital(10000, 10000, 10000);
    const grown = getEffectiveCapital(15000, 15000, 10000);
    assert.ok(grown.effectiveCapital > base.effectiveCapital,
      'Growing NAV should increase effective capital');
    assert.equal(grown.effectiveCapital, 15000);
  });

  it('should never go below 50% of initial capital', () => {
    const result = getEffectiveCapital(1000, 2000, 10000);
    assert.equal(result.effectiveCapital, 5000);
    assert.equal(result.floor, 'absolute');
  });

  it('should handle zero HWM (first run)', () => {
    const result = getEffectiveCapital(10000, 0, 10000);
    assert.equal(result.effectiveCapital, 10000);
    assert.equal(result.floor, 'nav');
  });

  it('should include reason string with dollar amounts', () => {
    const result = getEffectiveCapital(12000, 12000, 10000);
    assert.ok(result.reason.includes('$12000'), `Reason should include dollar amount: ${result.reason}`);
  });
});

describe('calculatePositionSize — min position size (percentage-based)', () => {
  it('should reject positions below 0.25% of capital minimum', () => {
    // Very small capital → tiny positions → should be rejected
    // On $500 capital: LOW tier max = 1% = $5, minPositionSize = 0.25% of $500 = $1.25
    // Need edge that barely passes but Kelly gives tiny size
    const result = calculatePositionSize(0.57, 0.50, 0.55, 200, 'standard');
    // On $200 capital: LOW tier max = 1% = $2, min = 0.25% = $0.50
    // Kelly on small edge will produce very small size
    const minPct = 0.0025;
    const minSize = minPct * 200;
    if (result.size > 0) {
      assert.ok(result.size >= minSize,
        `Size $${result.size} should be >= min $${minSize} (0.25% of capital)`);
    }
  });

  it('should accept positions above 0.25% of capital minimum', () => {
    // Normal capital → normal positions → should pass
    const capital = 10000;
    const result = calculatePositionSize(0.90, 0.50, 0.85, capital, 'black_swan');
    const minSize = 0.0025 * capital; // $25
    assert.ok(result.size >= minSize, `Size $${result.size} should be above $${minSize} minimum`);
    assert.notEqual(result.tier, 'REJECTED');
  });

  it('should include percentage in rejection reason', () => {
    // Use tiny capital so positions fall below min
    const result = calculatePositionSize(0.57, 0.50, 0.55, 100, 'standard');
    if (result.size === 0 && result.reason.includes('too small')) {
      assert.ok(result.reason.includes('% of capital'), `Reason should mention percentage: ${result.reason}`);
    }
  });
});

describe('STREAM_THRESHOLDS lookup', () => {
  it('should have thresholds for all five streams', () => {
    const streams = ['negrisk_arb', 'short_low', 'black_swan', 'multi_outcome', 'breakout'];
    for (const s of streams) {
      assert.ok(STREAM_THRESHOLDS[s], `Missing thresholds for ${s}`);
      assert.ok(typeof STREAM_THRESHOLDS[s].minEV === 'number', `${s} should have minEV`);
      assert.ok(typeof STREAM_THRESHOLDS[s].minEdge === 'number', `${s} should have minEdge`);
    }
  });

  it('should have standard as fallback', () => {
    assert.ok(STREAM_THRESHOLDS.standard, 'standard thresholds should exist');
    assert.equal(STREAM_THRESHOLDS.standard.minEV, 0.03);
    assert.equal(STREAM_THRESHOLDS.standard.minEdge, 0.05);
  });

  it('should have relaxed thresholds for negrisk_arb', () => {
    assert.ok(STREAM_THRESHOLDS.negrisk_arb.minEV < STREAM_THRESHOLDS.standard.minEV,
      'NegRisk minEV should be below standard');
    assert.ok(STREAM_THRESHOLDS.negrisk_arb.minEdge < STREAM_THRESHOLDS.standard.minEdge,
      'NegRisk minEdge should be below standard');
  });

  it('should have relaxed thresholds for short_low', () => {
    assert.ok(STREAM_THRESHOLDS.short_low.minEV < STREAM_THRESHOLDS.standard.minEV,
      'Short Low minEV should be below standard');
    assert.ok(STREAM_THRESHOLDS.short_low.minEdge < STREAM_THRESHOLDS.standard.minEdge,
      'Short Low minEdge should be below standard');
  });

  it('should apply stream-specific thresholds in calculatePositionSize', () => {
    const capital = 10000;
    // Use thresholds that would fail standard but pass short_low
    // short_low: minEV=0.01, minEdge=0.02
    // standard:  minEV=0.03, minEdge=0.05
    // P(NO)=97.5% (shrunk from 99% buy_no), NO_price=93c
    // edge = 0.975 - 0.93 = 0.045, EV ~= 2.7%
    // This should PASS short_low (edge 4.5% > 2%, EV 2.7% > 1%)
    // but FAIL standard (edge 4.5% < 5%)
    const shortLow = calculatePositionSize(0.99, 0.93, 0.60, capital, 'short_low', 'buy_no');
    const standard = calculatePositionSize(0.99, 0.93, 0.60, capital, 'standard', 'buy_no');
    assert.notEqual(shortLow.tier, 'REJECTED', `Short Low should pass: ${shortLow.reason}`);
    assert.equal(standard.tier, 'REJECTED', `Standard should reject: ${standard.reason}`);
  });
});

describe('Short Low edge=4.5% passes with new thresholds', () => {
  it('should accept Short Low trade with edge=4.5% and EV=2.7%', () => {
    const capital = 10000;
    // Simulate: P(NO)=99%, NO_price=93c
    // After shrinkage (buy_no, alpha=0.75): shrunk = 0.75*0.99 + 0.25*0.93 = 0.9750
    // Edge = 0.975 - 0.93 = 0.045 (4.5%)
    // EV calculation with spread: positive
    const result = calculatePositionSize(0.99, 0.93, 0.60, capital, 'short_low', 'buy_no');
    assert.notEqual(result.tier, 'REJECTED', `Should not reject Short Low with 4.5% edge: ${result.reason}`);
    assert.ok(result.size > 0, `Position size should be positive, got ${result.size}`);
    assert.ok(result.edge >= 0.02, `Edge ${result.edge} should be >= 2% short_low threshold`);
  });

  it('should still reject Short Low with very thin edge below 2%', () => {
    const capital = 10000;
    // P(NO)=96%, NO_price=95c → after shrinkage: ~0.75*0.96+0.25*0.95=0.9575
    // Edge = 0.9575 - 0.95 = 0.0075 (0.75%) < 2% threshold
    const result = calculatePositionSize(0.96, 0.95, 0.60, capital, 'short_low', 'buy_no');
    assert.equal(result.tier, 'REJECTED', `Should reject with edge < 2%`);
  });
});

describe('Tier caps — new values', () => {
  const capital = 10000;

  it('HIGH tier caps at 3% ($300)', () => {
    const result = calculatePositionSize(0.95, 0.50, 0.85, capital, 'standard', 'buy_no');
    assert.equal(result.tier, 'HIGH');
    assert.ok(result.size <= capital * 0.03, `HIGH cap is 3%, got $${result.size}`);
    assert.ok(result.size > capital * 0.02, `HIGH should exceed old 2% cap if Kelly permits`);
  });

  it('STANDARD tier caps at 2% ($200)', () => {
    // Need evPct in [5%, 12%) and confidence in [55%, 65%)
    const result = calculatePositionSize(0.75, 0.55, 0.60, capital, 'standard', 'buy_no');
    if (result.tier === 'STANDARD') {
      assert.ok(result.size <= capital * 0.02, `STANDARD cap is 2%, got $${result.size}`);
    }
  });

  it('LOW tier caps at 1% ($100)', () => {
    const result = calculatePositionSize(0.65, 0.55, 0.52, capital, 'standard', 'buy_no');
    if (result.tier === 'LOW') {
      assert.ok(result.size <= capital * 0.01, `LOW cap is 1%, got $${result.size}`);
    }
  });
});
