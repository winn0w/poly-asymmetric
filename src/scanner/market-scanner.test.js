/**
 * Unit tests for market-scanner.js
 * Tests pure/helper methods that don't require API calls:
 * _parsePrices, _categorizeEvent, _isNumericalPrediction,
 * _detectBlackSwan, _detectShortLow, _detectBreakoutCandidate,
 * _detectNegRiskArbitrage, _buildEventBundle, _deduplicateCandidates
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MarketScanner } from './market-scanner.js';

// Minimal config — enough for all unit-testable methods
const mockConfig = {
  scanner: {
    polymarketGammaBaseUrl: 'https://gamma-api.polymarket.com',
    minLiquidity: 20000,
    minMarketVolume24h: 10000,
    minDaysToExpiry: 3,
    maxDaysToExpiry: 365,
    minEventVolume: 1000000,
    skipNumericalPredictions: true,
    maxWashRiskScore: 0.6,
    blackSwanMinYesPrice: 0.85,
    blackSwanMaxNoPrice: 0.20,
    multiOutcomeMinMarkets: 3,
    multiOutcomeMaxAnalyze: 15,
    negRiskMinOverround: 0.025,
    negRiskMinDepth: 500,
    negRiskMinLegLiquidity: 100,
    negRiskMaxLegs: 20,
    maxEventsPerScan: 200,
    categoryWeights: {
      politics: 2.0, geopolitics: 2.0, economics: 2.0, tech: 1.5,
      entertainment: 1.5, crypto: 0.8, sports: 0.3, social: 0.3, other: 1.0,
    },
  },
  analyzer: { maxOracleRisk: 0.7 },
};

const scanner = new MarketScanner(mockConfig);

// =========================================================
// _parsePrices
// =========================================================

describe('MarketScanner._parsePrices', () => {
  it('should parse a JSON string of prices', () => {
    const result = scanner._parsePrices('["0.95","0.05"]');
    assert.deepEqual(result, [0.95, 0.05]);
  });

  it('should pass through a numeric array', () => {
    const result = scanner._parsePrices([0.3, 0.7]);
    assert.deepEqual(result, [0.3, 0.7]);
  });

  it('should return null for invalid input', () => {
    assert.equal(scanner._parsePrices('not json'), null);
    assert.equal(scanner._parsePrices(undefined), null);
    assert.equal(scanner._parsePrices(null), null);
  });
});

// =========================================================
// _categorizeEvent
// =========================================================

describe('MarketScanner._categorizeEvent', () => {
  it('should categorize Trump as politics', () => {
    const cat = scanner._categorizeEvent({ title: 'Will Trump win 2024?' }, {});
    assert.equal(cat, 'politics');
  });

  it('should categorize Bitcoin as crypto', () => {
    const cat = scanner._categorizeEvent({ title: 'Bitcoin price movement' }, {});
    assert.equal(cat, 'crypto');
  });

  it('should categorize NBA as sports', () => {
    const cat = scanner._categorizeEvent({ title: 'NBA Finals 2025' }, {});
    assert.equal(cat, 'sports');
  });

  it('should categorize Ukraine as geopolitics', () => {
    const cat = scanner._categorizeEvent({ title: 'Ukraine ceasefire deal' }, {});
    assert.equal(cat, 'geopolitics');
  });

  it('should categorize inflation as economics', () => {
    const cat = scanner._categorizeEvent({ title: 'Fed interest rate decision' }, {});
    assert.equal(cat, 'economics');
  });

  it('should categorize OpenAI as tech', () => {
    const cat = scanner._categorizeEvent({ title: 'OpenAI launches new model' }, {});
    assert.equal(cat, 'tech');
  });

  it('should categorize Oscar as entertainment', () => {
    const cat = scanner._categorizeEvent({ title: 'Oscar Best Picture 2025' }, {});
    assert.equal(cat, 'entertainment');
  });

  it('should categorize Elon tweet as social', () => {
    const cat = scanner._categorizeEvent({ title: 'Elon Musk tweet about X' }, {});
    assert.equal(cat, 'social');
  });

  it('should fall back to other for unknown topics', () => {
    const cat = scanner._categorizeEvent({ title: 'Random unrelated event' }, {});
    assert.equal(cat, 'other');
  });
});

// =========================================================
// _isNumericalPrediction
// =========================================================

describe('MarketScanner._isNumericalPrediction', () => {
  it('should detect dollar-amount price predictions', () => {
    assert.equal(scanner._isNumericalPrediction({ question: 'Bitcoin price above $100k' }), true);
  });

  it('should not flag non-numerical questions', () => {
    assert.equal(scanner._isNumericalPrediction({ question: 'Will Trump win?' }), false);
  });

  it('should detect crypto price predictions with hit keyword', () => {
    assert.equal(scanner._isNumericalPrediction({ question: 'ETH hit $5000' }), true);
  });

  it('should detect percentage-based economic predictions', () => {
    assert.equal(scanner._isNumericalPrediction({ question: 'CPI above 3.5%' }), true);
  });

  it('should detect "What price will BTC hit" pattern', () => {
    assert.equal(scanner._isNumericalPrediction({ question: 'What price will Bitcoin hit by Dec?' }), true);
  });

  it('should not flag simple yes/no political questions', () => {
    assert.equal(scanner._isNumericalPrediction({ question: 'Will the bill pass the Senate?' }), false);
  });
});

// =========================================================
// _detectBlackSwan
// =========================================================

describe('MarketScanner._detectBlackSwan', () => {
  const baseEvent = { id: 'e1', title: 'Test Event', slug: 'test-event' };

  it('should detect a valid black swan candidate', () => {
    const market = {
      id: 'm1', conditionId: 'c1', slug: 's1',
      question: 'Will impeachment happen?',
      outcomePrices: '["0.92","0.08"]',
      outcomes: '["Yes","No"]',
      volume24hr: 50000,
      liquidityNum: 100000,
      category: 'politics',
      daysToExpiry: 30,
    };
    const result = scanner._detectBlackSwan(market, baseEvent);
    assert.ok(result !== null, 'Should return a candidate');
    assert.equal(result.candidateType, 'black_swan');
    assert.ok(result.opportunityScore > 0);
  });

  it('should reject YES below threshold (0.70)', () => {
    const market = {
      id: 'm2', outcomePrices: '["0.70","0.30"]',
      volume24hr: 50000, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectBlackSwan(market, baseEvent), null);
  });

  it('should reject effectively settled markets (YES >= 0.99)', () => {
    const market = {
      id: 'm3', outcomePrices: '["0.99","0.01"]',
      volume24hr: 50000, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectBlackSwan(market, baseEvent), null);
  });

  it('should reject low-volume markets', () => {
    const market = {
      id: 'm4', outcomePrices: '["0.92","0.08"]',
      volume24hr: 500, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectBlackSwan(market, baseEvent), null);
  });

  it('should reject when NO price exceeds maxNoPrice', () => {
    const market = {
      id: 'm5', outcomePrices: '["0.85","0.25"]',
      volume24hr: 50000, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 30,
    };
    // noPrice 0.25 > maxNoPrice 0.20, should reject
    assert.equal(scanner._detectBlackSwan(market, baseEvent), null);
  });
});

// =========================================================
// _detectShortLow
// =========================================================

describe('MarketScanner._detectShortLow', () => {
  const baseEvent = { id: 'e1', title: 'Political Event', slug: 'political-event' };

  it('should detect a valid short_low candidate', () => {
    const market = {
      id: 'm1', conditionId: 'c1', slug: 's1',
      question: 'Will Trump resign?',
      outcomePrices: '["0.05","0.95"]',
      outcomes: '["Yes","No"]',
      volume24hr: 20000,
      liquidityNum: 100000,
      category: 'politics',
      daysToExpiry: 30,
    };
    const result = scanner._detectShortLow(market, baseEvent);
    assert.ok(result !== null, 'Should return a candidate');
    assert.equal(result.candidateType, 'short_low');
    assert.ok(result.opportunityScore > 0);
  });

  it('should reject YES price too high (0.50)', () => {
    const market = {
      id: 'm2', outcomePrices: '["0.50","0.50"]',
      volume24hr: 20000, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectShortLow(market, baseEvent), null);
  });

  it('should reject sports category', () => {
    const market = {
      id: 'm3', outcomePrices: '["0.05","0.95"]',
      volume24hr: 20000, liquidityNum: 100000,
      category: 'sports', daysToExpiry: 30,
    };
    const event = { id: 'e2', title: 'NBA Finals winner', slug: 'nba-finals' };
    assert.equal(scanner._detectShortLow(market, event), null);
  });

  it('should reject very low YES price (< 0.005)', () => {
    const market = {
      id: 'm4', outcomePrices: '["0.003","0.997"]',
      volume24hr: 20000, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectShortLow(market, baseEvent), null);
  });

  it('should reject markets close to expiry (< 7 days)', () => {
    const market = {
      id: 'm5', outcomePrices: '["0.05","0.95"]',
      volume24hr: 20000, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 3,
    };
    assert.equal(scanner._detectShortLow(market, baseEvent), null);
  });

  it('should reject low volume markets', () => {
    const market = {
      id: 'm6', outcomePrices: '["0.05","0.95"]',
      volume24hr: 500, liquidityNum: 100000,
      category: 'politics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectShortLow(market, baseEvent), null);
  });
});

// =========================================================
// _detectBreakoutCandidate
// =========================================================

describe('MarketScanner._detectBreakoutCandidate', () => {
  const baseEvent = { id: 'e1', title: 'Geopolitics event', slug: 'geo-event' };

  it('should detect a valid breakout candidate', () => {
    const market = {
      id: 'm1', conditionId: 'c1', slug: 's1',
      question: 'Will sanctions be imposed?',
      outcomePrices: '["0.08","0.92"]',
      outcomes: '["Yes","No"]',
      volume24hr: 20000,
      liquidityNum: 50000,  // >= minLiquidity * 1.5 = 30000
      category: 'geopolitics',
      daysToExpiry: 30,
    };
    const result = scanner._detectBreakoutCandidate(market, baseEvent);
    assert.ok(result !== null, 'Should return a candidate');
    assert.equal(result.candidateType, 'breakout');
    assert.ok(result.opportunityScore > 0);
  });

  it('should reject YES price too high (>= 0.15)', () => {
    const market = {
      id: 'm2', outcomePrices: '["0.20","0.80"]',
      volume24hr: 20000, liquidityNum: 50000,
      category: 'geopolitics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectBreakoutCandidate(market, baseEvent), null);
  });

  it('should reject insufficient liquidity', () => {
    const market = {
      id: 'm3', outcomePrices: '["0.08","0.92"]',
      volume24hr: 20000, liquidityNum: 20000,  // needs >= 30000
      category: 'geopolitics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectBreakoutCandidate(market, baseEvent), null);
  });

  it('should reject very low YES price (< 0.005)', () => {
    const market = {
      id: 'm4', outcomePrices: '["0.003","0.997"]',
      volume24hr: 20000, liquidityNum: 50000,
      category: 'geopolitics', daysToExpiry: 30,
    };
    assert.equal(scanner._detectBreakoutCandidate(market, baseEvent), null);
  });
});

// =========================================================
// _detectNegRiskArbitrage
// =========================================================

describe('MarketScanner._detectNegRiskArbitrage', () => {
  const baseEvent = { id: 'e1', title: 'Who will win election?', slug: 'election' };

  function makeMarket(id, yesPrice, noPrice, liquidity = 1000) {
    return {
      id,
      question: `Outcome ${id}`,
      outcomePrices: JSON.stringify([String(yesPrice), String(noPrice)]),
      liquidityNum: liquidity,
    };
  }

  it('should detect arb when sumNo < 1.0 - fees', () => {
    // 3 markets: NO prices sum to 0.90 (each NO=0.30), well below 1.0 - 0.025 = 0.975
    const markets = [
      makeMarket('m1', 0.70, 0.30, 500),
      makeMarket('m2', 0.10, 0.30, 500),
      makeMarket('m3', 0.20, 0.30, 500),
    ];
    const result = scanner._detectNegRiskArbitrage(baseEvent, markets);
    assert.ok(result !== null, 'Should detect arb');
    assert.equal(result.candidateType, 'negrisk_arb');
    assert.equal(result.arbType, 'buy_all_no');
    assert.ok(result.arbProfit > 0);
  });

  it('should return null when no arb exists (sumNo = 1.0)', () => {
    const markets = [
      makeMarket('m1', 0.50, 0.50, 500),
      makeMarket('m2', 0.30, 0.30, 500),
      makeMarket('m3', 0.20, 0.20, 500),
    ];
    const result = scanner._detectNegRiskArbitrage(baseEvent, markets);
    assert.equal(result, null);
  });

  it('should return null when markets have low liquidity', () => {
    const markets = [
      makeMarket('m1', 0.70, 0.30, 10),  // below negRiskMinLegLiquidity=100
      makeMarket('m2', 0.10, 0.30, 10),
      makeMarket('m3', 0.20, 0.30, 10),
    ];
    const result = scanner._detectNegRiskArbitrage(baseEvent, markets);
    assert.equal(result, null);
  });

  it('should return null with fewer than 3 markets', () => {
    const markets = [
      makeMarket('m1', 0.70, 0.30, 500),
      makeMarket('m2', 0.30, 0.70, 500),
    ];
    assert.equal(scanner._detectNegRiskArbitrage(baseEvent, markets), null);
  });

  it('should skip crypto price prediction events', () => {
    const cryptoEvent = { id: 'e2', title: 'Bitcoin price hit $100k?', slug: 'btc-price' };
    const markets = [
      makeMarket('m1', 0.70, 0.30, 500),
      makeMarket('m2', 0.10, 0.30, 500),
      makeMarket('m3', 0.20, 0.30, 500),
    ];
    assert.equal(scanner._detectNegRiskArbitrage(cryptoEvent, markets), null);
  });

  it('should detect overround arb (sell_overround)', () => {
    // sumYes = 1.15, overround = 0.15 > fees (0.025)
    // sumNo = 0.85 < 0.975, so buy_all_no check triggers first
    // Need sumNo >= 0.975 but overround > 0.025
    // sumYes = 1.06, sumNo = (each no = 1 - yes) so sumNo = 3 - 1.06 = 1.94... that's too high
    // Actually need to craft prices more carefully:
    // If outcomePrices[1] is set independently of [0]:
    const markets = [
      makeMarket('m1', 0.40, 0.65, 500),
      makeMarket('m2', 0.35, 0.70, 500),
      makeMarket('m3', 0.35, 0.70, 500),
    ];
    // sumYes = 1.10, overround = 0.10 > 0.025
    // sumNo = 2.05, so 1.0 - sumNo = -1.05 (not < 1.0 - fees) -- buy_all_no not triggered
    // But sumNo > 0.975 so buy_all_no condition: sumNo < 1.0 - 0.025 = 0.975 -> 2.05 < 0.975 is false
    // So overround path triggers: overround(0.10) > fees(0.025) -> arb
    const result = scanner._detectNegRiskArbitrage(baseEvent, markets);
    assert.ok(result !== null, 'Should detect overround arb');
    assert.equal(result.arbType, 'sell_overround');
  });
});

// =========================================================
// _buildEventBundle
// =========================================================

describe('MarketScanner._buildEventBundle', () => {
  const baseEvent = { id: 'e1', title: 'Election outcome', slug: 'election' };

  function makeValidMarket(id, yesPrice, volume24h = 20000, liquidity = 50000) {
    return {
      id,
      question: `Option ${id}?`,
      outcomePrices: JSON.stringify([String(yesPrice), String(1 - yesPrice)]),
      volume24hr: volume24h,
      liquidityNum: liquidity,
      washRisk: 0.1,
      oracleRisk: 0.2,
    };
  }

  it('should build a bundle with 3+ valid markets', () => {
    const markets = [
      makeValidMarket('m1', 0.40),
      makeValidMarket('m2', 0.35),
      makeValidMarket('m3', 0.25),
    ];
    const result = scanner._buildEventBundle(baseEvent, markets);
    assert.ok(result !== null, 'Should return a bundle');
    assert.equal(result.candidateType, 'multi_outcome');
    assert.equal(result.marketCount, 3);
    assert.ok(result.bundleScore > 0);
  });

  it('should return null with fewer than minMarkets', () => {
    const markets = [
      makeValidMarket('m1', 0.40),
      makeValidMarket('m2', 0.60),
    ];
    assert.equal(scanner._buildEventBundle(baseEvent, markets), null);
  });

  it('should count neglected low-price low-volume answers', () => {
    const markets = [
      makeValidMarket('m1', 0.50, 50000),
      makeValidMarket('m2', 0.40, 40000),
      makeValidMarket('m3', 0.05, 1000),  // low price + low volume = neglected
      makeValidMarket('m4', 0.03, 500),   // neglected
    ];
    const result = scanner._buildEventBundle(baseEvent, markets);
    assert.ok(result !== null);
    assert.ok(result.neglectedCount >= 2, `Expected >= 2 neglected, got ${result.neglectedCount}`);
  });

  it('should include correct totals', () => {
    const markets = [
      makeValidMarket('m1', 0.40, 10000, 30000),
      makeValidMarket('m2', 0.35, 20000, 40000),
      makeValidMarket('m3', 0.25, 30000, 50000),
    ];
    const result = scanner._buildEventBundle(baseEvent, markets);
    assert.equal(result.totalVolume24h, 60000);
    assert.equal(result.totalLiquidity, 120000);
  });
});

// =========================================================
// _deduplicateCandidates
// =========================================================

describe('MarketScanner._deduplicateCandidates', () => {
  it('should remove breakout candidates that overlap with short_low', () => {
    const shortLow = [{ marketId: 'A' }, { marketId: 'B' }];
    const breakout = [{ marketId: 'A' }, { marketId: 'C' }];
    const result = scanner._deduplicateCandidates(shortLow, breakout);
    assert.equal(result.length, 1);
    assert.equal(result[0].marketId, 'C');
  });

  it('should keep all breakout when no overlap', () => {
    const shortLow = [{ marketId: 'A' }];
    const breakout = [{ marketId: 'B' }, { marketId: 'C' }];
    const result = scanner._deduplicateCandidates(shortLow, breakout);
    assert.equal(result.length, 2);
  });

  it('should handle empty arrays', () => {
    assert.deepEqual(scanner._deduplicateCandidates([], []), []);
    assert.deepEqual(scanner._deduplicateCandidates([], [{ marketId: 'A' }]), [{ marketId: 'A' }]);
    assert.deepEqual(scanner._deduplicateCandidates([{ marketId: 'A' }], []), []);
  });
});
