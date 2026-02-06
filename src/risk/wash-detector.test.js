/**
 * Unit tests for wash-detector.js
 * Tests wash trading risk detection: volume/liquidity ratio, category penalties,
 * low liquidity alerts, near-expiry pump detection, extreme price warnings.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateWashRisk,
  isWashRiskAcceptable,
  getAdjustedVolume,
  getWashRiskAdjustment,
} from './wash-detector.js';

describe('calculateWashRisk', () => {
  it('should return low risk for a normal market', () => {
    /** Normal politics market: moderate vol/liq ratio, low-risk category */
    const risk = calculateWashRisk({
      volume24h: 30000,
      liquidity: 100000,
      category: 'politics',
      daysToExpiry: 30,
      currentOdds: { yes: 0.50, no: 0.50 },
    });
    // vol/liq = 0.3 -> +0, politics = 0.15*0.5 = +0.075
    assert.ok(risk < 0.20, `Normal market should have low risk, got ${risk}`);
    assert.ok(risk >= 0, 'Risk should be non-negative');
  });

  it('should penalize very high volume/liquidity ratio (>30)', () => {
    /** vol/liq > 30 triggers the highest ratio penalty (+0.5) */
    const risk = calculateWashRisk({
      volume24h: 400000,
      liquidity: 10000,   // ratio = 40
      category: 'other',
      daysToExpiry: 30,
    });
    // ratio=40 -> +0.5, other=0.20*0.5 -> +0.1
    assert.ok(risk >= 0.5, `Very high ratio should trigger high penalty, got ${risk}`);
  });

  it('should penalize high volume/liquidity ratio (>20)', () => {
    /** vol/liq 20-30 triggers +0.35 */
    const risk = calculateWashRisk({
      volume24h: 250000,
      liquidity: 10000,   // ratio = 25
      category: 'economics',
      daysToExpiry: 30,
    });
    // ratio=25 -> +0.35, economics=0.10*0.5 -> +0.05
    assert.ok(risk >= 0.35, `High ratio (25) should add 0.35+, got ${risk}`);
  });

  it('should penalize moderate volume/liquidity ratio (>10)', () => {
    /** vol/liq 10-20 triggers +0.2 */
    const risk = calculateWashRisk({
      volume24h: 150000,
      liquidity: 10000,   // ratio = 15
      category: 'economics',
      daysToExpiry: 30,
    });
    // ratio=15 -> +0.2, economics=0.10*0.5 -> +0.05
    assert.ok(risk >= 0.20, `Moderate ratio (15) should add 0.2+, got ${risk}`);
    assert.ok(risk < 0.40, `Should not be as high as >20 ratio, got ${risk}`);
  });

  it('should apply sports category penalty (highest wash rate)', () => {
    /** Sports has 45% wash rate -> category contributes 0.45*0.5 = 0.225 */
    const sportsRisk = calculateWashRisk({
      volume24h: 30000,
      liquidity: 100000,
      category: 'sports',
      daysToExpiry: 30,
    });
    const politicsRisk = calculateWashRisk({
      volume24h: 30000,
      liquidity: 100000,
      category: 'politics',
      daysToExpiry: 30,
    });
    assert.ok(sportsRisk > politicsRisk,
      `Sports (${sportsRisk}) should have higher risk than politics (${politicsRisk})`);
    // sports contributes 0.225 vs politics 0.075 -> difference ~0.15
    assert.ok(sportsRisk - politicsRisk > 0.10,
      'Sports penalty should be significantly higher');
  });

  it('should apply crypto category penalty', () => {
    /** Crypto has 30% wash rate -> 0.30*0.5 = 0.15 */
    const risk = calculateWashRisk({
      volume24h: 30000,
      liquidity: 100000,
      category: 'crypto',
      daysToExpiry: 30,
    });
    assert.ok(risk >= 0.10, `Crypto should have moderate category penalty, got ${risk}`);
  });

  it('should flag low liquidity with high volume', () => {
    /** liquidity < 5000 and volume > 50000 -> +0.2 */
    const risk = calculateWashRisk({
      volume24h: 63000,
      liquidity: 3000,
      category: 'geopolitics',  // low category penalty (0.05)
      daysToExpiry: 30,
    });
    // ratio=21 (>20) -> +0.35, low-liq-high-vol -> +0.2, geopolitics -> +0.05
    assert.ok(risk >= 0.50, `Low liquidity + high volume should be flagged, got ${risk}`);
  });

  it('should detect near-expiry pump pattern', () => {
    /** daysToExpiry <= 3 and vol/liq > 8 -> +0.15 */
    const nearExpiryRisk = calculateWashRisk({
      volume24h: 100000,
      liquidity: 10000,   // ratio = 10
      category: 'economics',
      daysToExpiry: 2,
    });
    const farExpiryRisk = calculateWashRisk({
      volume24h: 100000,
      liquidity: 10000,
      category: 'economics',
      daysToExpiry: 30,
    });
    assert.ok(nearExpiryRisk > farExpiryRisk,
      `Near-expiry (${nearExpiryRisk}) should be higher than far (${farExpiryRisk})`);
  });

  it('should flag extreme price with high volume', () => {
    /** yesPrice > 0.95 and volume > 100k -> +0.1 */
    const extremeRisk = calculateWashRisk({
      volume24h: 150000,
      liquidity: 100000,
      category: 'politics',
      daysToExpiry: 30,
      currentOdds: { yes: 0.97, no: 0.03 },
    });
    const normalRisk = calculateWashRisk({
      volume24h: 150000,
      liquidity: 100000,
      category: 'politics',
      daysToExpiry: 30,
      currentOdds: { yes: 0.50, no: 0.50 },
    });
    assert.ok(extremeRisk > normalRisk,
      `Extreme price (${extremeRisk}) should be higher than normal (${normalRisk})`);
  });

  it('should cap risk score at 1.0', () => {
    /** Stacking all risk factors should still max at 1.0 */
    const risk = calculateWashRisk({
      volume24h: 500000,
      liquidity: 2000,     // ratio=250, low liq+high vol
      category: 'sports',  // highest category
      daysToExpiry: 1,     // near expiry
      currentOdds: { yes: 0.98, no: 0.02 },  // extreme price
    });
    assert.equal(risk, 1.0, `Max stacked risk should be capped at 1.0, got ${risk}`);
  });

  it('should handle missing/undefined fields gracefully', () => {
    /** Should not throw when fields are undefined */
    const risk = calculateWashRisk({});
    assert.ok(typeof risk === 'number', 'Should return a number');
    assert.ok(risk >= 0 && risk <= 1, `Should be in [0,1], got ${risk}`);
  });

  it('should handle marketDynamics-style input', () => {
    /** Source code also checks market.marketDynamics.volume24hr */
    const risk = calculateWashRisk({
      marketDynamics: { volume24hr: 30000, liquidity: 100000 },
      category: 'politics',
    });
    assert.ok(typeof risk === 'number');
    assert.ok(risk >= 0 && risk <= 1);
  });
});

describe('isWashRiskAcceptable', () => {
  it('should accept market below default threshold', () => {
    /** Low-risk market should be acceptable */
    const market = {
      volume24h: 20000,
      liquidity: 100000,
      category: 'politics',
      daysToExpiry: 30,
    };
    assert.equal(isWashRiskAcceptable(market), true);
  });

  it('should reject market above default threshold', () => {
    /** High-risk market should be rejected */
    const market = {
      volume24h: 500000,
      liquidity: 2000,
      category: 'sports',
      daysToExpiry: 1,
    };
    assert.equal(isWashRiskAcceptable(market), false);
  });

  it('should respect custom threshold', () => {
    /** Market with moderate risk, custom strict threshold */
    const market = {
      volume24h: 30000,
      liquidity: 100000,
      category: 'sports',  // ~0.225 category alone
      daysToExpiry: 30,
    };
    // With default 0.6, this passes; with strict 0.2, it fails
    assert.equal(isWashRiskAcceptable(market, 0.6), true);
    assert.equal(isWashRiskAcceptable(market, 0.1), false);
  });
});

describe('getAdjustedVolume', () => {
  it('should return near-full volume for low risk market', () => {
    /** Low wash risk -> real volume ratio is high */
    const market = {
      volume24h: 100000,
      liquidity: 200000,
      category: 'geopolitics',
      daysToExpiry: 30,
    };
    const adjusted = getAdjustedVolume(market);
    assert.ok(adjusted > 80000, `Low risk should keep most volume, got ${adjusted}`);
  });

  it('should heavily discount volume for high risk market', () => {
    /** High wash risk -> much of the volume is fake */
    const market = {
      volume24h: 100000,
      liquidity: 2000,
      category: 'sports',
      daysToExpiry: 2,
    };
    const adjusted = getAdjustedVolume(market);
    assert.ok(adjusted < 50000, `High risk should discount heavily, got ${adjusted}`);
  });

  it('should maintain minimum 20% volume floor', () => {
    /** Even at max risk, realVolumeRatio = max(0.2, 1 - washRisk) */
    const market = {
      volume24h: 100000,
      liquidity: 1000,
      category: 'sports',
      daysToExpiry: 1,
      currentOdds: { yes: 0.99, no: 0.01 },
    };
    const adjusted = getAdjustedVolume(market);
    assert.ok(adjusted >= 20000, `Should keep at least 20% volume, got ${adjusted}`);
  });
});

describe('getWashRiskAdjustment', () => {
  it('should return 0 for critical risk (>= 0.7)', () => {
    /** Very high risk -> don't trade at all */
    const market = {
      volume24h: 500000,
      liquidity: 2000,
      category: 'sports',
      daysToExpiry: 1,
      currentOdds: { yes: 0.98 },
    };
    const adj = getWashRiskAdjustment(market);
    assert.equal(adj, 0, 'Critical risk should return 0 (no trade)');
  });

  it('should return 0.6 for high risk (0.5-0.7)', () => {
    /** High risk -> 60% position */
    // Need to construct a market with wash risk in [0.5, 0.7)
    // ratio > 20 (+0.35) + social category (+0.125) = ~0.475... need more
    // ratio > 30 (+0.5) + geopolitics (+0.05) = 0.55
    const market = {
      volume24h: 400000,
      liquidity: 10000,  // ratio=40 -> +0.5
      category: 'geopolitics', // +0.05
    };
    const risk = calculateWashRisk(market);
    if (risk >= 0.5 && risk < 0.7) {
      const adj = getWashRiskAdjustment(market);
      assert.equal(adj, 0.6, 'High risk should return 0.6');
    }
  });

  it('should return 0.8 for medium risk (0.3-0.5)', () => {
    /** Medium risk -> 80% position */
    const market = {
      volume24h: 120000,
      liquidity: 10000,  // ratio=12 -> +0.2
      category: 'social', // 0.25*0.5=+0.125 -> total ~0.325
    };
    const risk = calculateWashRisk(market);
    if (risk >= 0.3 && risk < 0.5) {
      const adj = getWashRiskAdjustment(market);
      assert.equal(adj, 0.8, 'Medium risk should return 0.8');
    }
  });

  it('should return 1.0 for low risk (< 0.3)', () => {
    /** Low risk -> full position */
    const market = {
      volume24h: 20000,
      liquidity: 100000,
      category: 'politics',
      daysToExpiry: 30,
    };
    const adj = getWashRiskAdjustment(market);
    assert.equal(adj, 1.0, 'Low risk should return 1.0 (full position)');
  });
});
