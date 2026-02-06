/**
 * Unit tests for negrisk-discovery.js
 * Tests: _buildSet, _detectChanges, getValidSets, toScannerFormat
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { NegRiskDiscovery } from './negrisk-discovery.js';

// Minimal config for testing (no real API needed for unit tests)
const defaultConfig = {
  api: {},            // stub — unit tests don't call discover()
  minLegs: 3,
  maxLegs: 20,
  minLegLiquidity: 100,
  validityThreshold: 0.15,
};

function makeDiscovery(overrides = {}) {
  return new NegRiskDiscovery({ ...defaultConfig, ...overrides });
}

function makeEvent(id = 'evt1', title = 'Who will win?') {
  return { id, title, slug: 'who-will-win', category: 'politics' };
}

function makeMarket(id, yesPrice, noPrice, liquidity = 500) {
  return {
    id,
    question: `Outcome ${id}?`,
    outcomePrices: JSON.stringify([String(yesPrice), String(noPrice)]),
    liquidity,
  };
}

// =========================================================
// _buildSet
// =========================================================

describe('NegRiskDiscovery._buildSet', () => {
  const discovery = makeDiscovery();
  const event = makeEvent();

  it('should build a valid set when 4 markets sum YES close to 1.0', () => {
    const markets = [
      makeMarket('m1', 0.25, 0.75),
      makeMarket('m2', 0.25, 0.75),
      makeMarket('m3', 0.25, 0.75),
      makeMarket('m4', 0.25, 0.75),
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null, 'Should return a NegRiskSet');
    assert.equal(set.eventId, 'evt1');
    assert.equal(set.eventTitle, 'Who will win?');
    assert.equal(set.legCount, 4);
    assert.equal(set.isValid, true);
    assert.ok(Math.abs(set.sumYes - 1.0) <= 0.15);
    assert.ok(set.totalLiquidity === 2000);
    assert.ok(set.discoveredAt);
  });

  it('should mark set as invalid when sumYes deviates too far (1.5)', () => {
    // 4 markets each with yesPrice=0.375, sumYes=1.5, deviation=0.5 > 0.15
    const markets = [
      makeMarket('m1', 0.375, 0.625),
      makeMarket('m2', 0.375, 0.625),
      makeMarket('m3', 0.375, 0.625),
      makeMarket('m4', 0.375, 0.625),
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null, 'Should still return a set object');
    assert.equal(set.isValid, false);
    assert.ok(set.deviation > 0.15);
  });

  it('should return null when fewer than minLegs valid markets (2 < 3)', () => {
    const markets = [
      makeMarket('m1', 0.50, 0.50),
      makeMarket('m2', 0.50, 0.50),
    ];
    const result = discovery._buildSet(event, markets);
    assert.equal(result, null);
  });

  it('should skip markets with low liquidity', () => {
    // 4 markets, but 2 have liquidity below minLegLiquidity=100
    const markets = [
      makeMarket('m1', 0.30, 0.70, 500),
      makeMarket('m2', 0.30, 0.70, 500),
      makeMarket('m3', 0.20, 0.80, 500),
      makeMarket('m4', 0.20, 0.80, 50),   // below 100
      makeMarket('m5', 0.10, 0.90, 10),   // below 100
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null, 'Should still build a set from 3 valid markets');
    assert.equal(set.legCount, 3);
    // Only m1, m2, m3 counted
    assert.ok(set.totalLiquidity === 1500);
  });

  it('should skip markets with invalid prices (non-parseable JSON)', () => {
    const markets = [
      makeMarket('m1', 0.30, 0.70),
      makeMarket('m2', 0.30, 0.70),
      makeMarket('m3', 0.40, 0.60),
      { id: 'm4', question: 'Bad?', outcomePrices: 'not-json', liquidity: 500 },
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null);
    assert.equal(set.legCount, 3);
  });

  it('should skip markets with yesPrice <= 0 or >= 1', () => {
    const markets = [
      makeMarket('m1', 0.30, 0.70),
      makeMarket('m2', 0.30, 0.70),
      makeMarket('m3', 0.40, 0.60),
      makeMarket('m4', 0.00, 1.00),  // yesPrice=0, skipped
      makeMarket('m5', 1.00, 0.00),  // yesPrice=1, skipped
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null);
    assert.equal(set.legCount, 3);
  });

  it('should return null when exceeding maxLegs', () => {
    const d = makeDiscovery({ maxLegs: 3 });
    const markets = [
      makeMarket('m1', 0.20, 0.80),
      makeMarket('m2', 0.20, 0.80),
      makeMarket('m3', 0.20, 0.80),
      makeMarket('m4', 0.20, 0.80),
    ];
    const result = d._buildSet(event, markets);
    assert.equal(result, null);
  });

  it('should handle outcomePrices as an array (not a JSON string)', () => {
    const markets = [
      { id: 'm1', question: 'A?', outcomePrices: [0.30, 0.70], liquidity: 500 },
      { id: 'm2', question: 'B?', outcomePrices: [0.30, 0.70], liquidity: 500 },
      { id: 'm3', question: 'C?', outcomePrices: [0.40, 0.60], liquidity: 500 },
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null);
    assert.equal(set.legCount, 3);
    assert.ok(Math.abs(set.sumYes - 1.0) < 0.01);
  });

  it('should handle liquidityNum fallback', () => {
    const markets = [
      { id: 'm1', question: 'A?', outcomePrices: [0.30, 0.70], liquidityNum: 500 },
      { id: 'm2', question: 'B?', outcomePrices: [0.30, 0.70], liquidityNum: 500 },
      { id: 'm3', question: 'C?', outcomePrices: [0.40, 0.60], liquidityNum: 500 },
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null);
    assert.equal(set.legCount, 3);
    assert.equal(set.totalLiquidity, 1500);
  });

  it('should skip markets with outcomePrices array too short (< 2 elements)', () => {
    const markets = [
      makeMarket('m1', 0.30, 0.70),
      makeMarket('m2', 0.30, 0.70),
      makeMarket('m3', 0.40, 0.60),
      { id: 'm4', question: 'D?', outcomePrices: '[0.50]', liquidity: 500 },
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null);
    assert.equal(set.legCount, 3);
  });

  it('should compute noPrice as 1-yesPrice when noPrice is 0', () => {
    // parseFloat("0") is 0, so noPrice = 1 - yesPrice
    const markets = [
      { id: 'm1', question: 'A?', outcomePrices: ['0.30', '0'], liquidity: 500 },
      { id: 'm2', question: 'B?', outcomePrices: ['0.30', '0'], liquidity: 500 },
      { id: 'm3', question: 'C?', outcomePrices: ['0.40', '0'], liquidity: 500 },
    ];
    const set = discovery._buildSet(event, markets);

    assert.ok(set !== null);
    // noPrice should fallback to (1 - yesPrice) for each
    const m1outcome = set.outcomes.find(o => o.marketId === 'm1');
    assert.ok(Math.abs(m1outcome.noPrice - 0.70) < 0.01);
  });
});

// =========================================================
// _detectChanges
// =========================================================

describe('NegRiskDiscovery._detectChanges', () => {
  let discovery;

  beforeEach(() => {
    discovery = makeDiscovery();
  });

  it('should detect new set as "added" when not in previous', () => {
    // _previousSets is empty initially
    const currentSets = new Map();
    currentSets.set('evt1', { legCount: 4, sumYes: 1.0 });

    const changes = discovery._detectChanges(currentSets);

    assert.deepEqual(changes.added, ['evt1']);
    assert.deepEqual(changes.removed, []);
    assert.deepEqual(changes.changed, []);
  });

  it('should detect set in previous but not in current as "removed"', () => {
    // Seed previousSets
    discovery._previousSets = new Map();
    discovery._previousSets.set('evt1', { legCount: 4, sumYes: 1.0 });

    const currentSets = new Map(); // empty = evt1 was removed

    const changes = discovery._detectChanges(currentSets);

    assert.deepEqual(changes.added, []);
    assert.deepEqual(changes.removed, ['evt1']);
    assert.deepEqual(changes.changed, []);
  });

  it('should detect set with changed leg count as "changed"', () => {
    discovery._previousSets = new Map();
    discovery._previousSets.set('evt1', { legCount: 4, sumYes: 1.0 });

    const currentSets = new Map();
    currentSets.set('evt1', { legCount: 5, sumYes: 1.0 });

    const changes = discovery._detectChanges(currentSets);

    assert.deepEqual(changes.added, []);
    assert.deepEqual(changes.removed, []);
    assert.deepEqual(changes.changed, ['evt1']);
  });

  it('should detect set with significantly changed sumYes as "changed"', () => {
    discovery._previousSets = new Map();
    discovery._previousSets.set('evt1', { legCount: 4, sumYes: 1.0 });

    const currentSets = new Map();
    currentSets.set('evt1', { legCount: 4, sumYes: 1.05 }); // diff > 0.01

    const changes = discovery._detectChanges(currentSets);

    assert.deepEqual(changes.changed, ['evt1']);
  });

  it('should report no changes when sets are identical', () => {
    discovery._previousSets = new Map();
    discovery._previousSets.set('evt1', { legCount: 4, sumYes: 1.0 });

    const currentSets = new Map();
    currentSets.set('evt1', { legCount: 4, sumYes: 1.0 });

    const changes = discovery._detectChanges(currentSets);

    assert.deepEqual(changes.added, []);
    assert.deepEqual(changes.removed, []);
    assert.deepEqual(changes.changed, []);
  });

  it('should handle multiple changes in a single run', () => {
    discovery._previousSets = new Map();
    discovery._previousSets.set('evt1', { legCount: 3, sumYes: 0.95 });
    discovery._previousSets.set('evt2', { legCount: 4, sumYes: 1.0 }); // will be removed
    discovery._previousSets.set('evt3', { legCount: 5, sumYes: 1.02 }); // unchanged

    const currentSets = new Map();
    currentSets.set('evt1', { legCount: 4, sumYes: 0.95 }); // changed (legCount)
    // evt2 removed
    currentSets.set('evt3', { legCount: 5, sumYes: 1.02 }); // unchanged
    currentSets.set('evt4', { legCount: 3, sumYes: 0.98 }); // added

    const changes = discovery._detectChanges(currentSets);

    assert.deepEqual(changes.added, ['evt4']);
    assert.deepEqual(changes.removed, ['evt2']);
    assert.deepEqual(changes.changed, ['evt1']);
  });

  it('should not flag tiny sumYes changes (< 0.01) as changed', () => {
    discovery._previousSets = new Map();
    discovery._previousSets.set('evt1', { legCount: 4, sumYes: 1.0 });

    const currentSets = new Map();
    currentSets.set('evt1', { legCount: 4, sumYes: 1.005 }); // diff = 0.005 < 0.01

    const changes = discovery._detectChanges(currentSets);

    assert.deepEqual(changes.changed, []);
  });
});

// =========================================================
// getValidSets
// =========================================================

describe('NegRiskDiscovery.getValidSets', () => {
  const discovery = makeDiscovery();

  it('should return only valid sets from a mix', () => {
    const sets = new Map();
    sets.set('evt1', { isValid: true, legCount: 4 });
    sets.set('evt2', { isValid: false, legCount: 3 });
    sets.set('evt3', { isValid: true, legCount: 5 });
    sets.set('evt4', { isValid: false, legCount: 6 });

    const valid = discovery.getValidSets(sets);

    assert.equal(valid.size, 2);
    assert.ok(valid.has('evt1'));
    assert.ok(valid.has('evt3'));
    assert.ok(!valid.has('evt2'));
    assert.ok(!valid.has('evt4'));
  });

  it('should return empty map when no sets are valid', () => {
    const sets = new Map();
    sets.set('evt1', { isValid: false });
    sets.set('evt2', { isValid: false });

    const valid = discovery.getValidSets(sets);
    assert.equal(valid.size, 0);
  });

  it('should return all sets when all are valid', () => {
    const sets = new Map();
    sets.set('evt1', { isValid: true });
    sets.set('evt2', { isValid: true });

    const valid = discovery.getValidSets(sets);
    assert.equal(valid.size, 2);
  });

  it('should handle empty input map', () => {
    const valid = discovery.getValidSets(new Map());
    assert.equal(valid.size, 0);
  });
});

// =========================================================
// toScannerFormat
// =========================================================

describe('NegRiskDiscovery.toScannerFormat', () => {
  const discovery = makeDiscovery();

  it('should convert a valid set to scanner format', () => {
    const sets = new Map();
    sets.set('evt1', {
      eventId: 'evt1',
      eventTitle: 'Who will win?',
      eventSlug: 'who-will-win',
      isValid: true,
      outcomes: [
        { marketId: 'm1', question: 'Alice?', yesPrice: 0.40, noPrice: 0.60, liquidity: 500 },
        { marketId: 'm2', question: 'Bob?', yesPrice: 0.35, noPrice: 0.65, liquidity: 500 },
        { marketId: 'm3', question: 'Carol?', yesPrice: 0.25, noPrice: 0.75, liquidity: 500 },
      ],
    });

    const result = discovery.toScannerFormat(sets);

    assert.equal(result.size, 1);
    assert.ok(result.has('evt1'));

    const entry = result.get('evt1');
    assert.deepEqual(entry.event, {
      id: 'evt1',
      title: 'Who will win?',
      slug: 'who-will-win',
      negRisk: true,
    });
    assert.equal(entry.markets.length, 3);
    assert.equal(entry.markets[0].id, 'm1');
    assert.equal(entry.markets[0].question, 'Alice?');
    assert.deepEqual(entry.markets[0].outcomePrices, [0.40, 0.60]);
    assert.equal(entry.markets[0].liquidityNum, 500);
  });

  it('should exclude invalid sets from output', () => {
    const sets = new Map();
    sets.set('evt1', {
      eventId: 'evt1',
      eventTitle: 'Valid event',
      eventSlug: 'valid',
      isValid: true,
      outcomes: [
        { marketId: 'm1', question: 'A?', yesPrice: 0.50, noPrice: 0.50, liquidity: 500 },
        { marketId: 'm2', question: 'B?', yesPrice: 0.30, noPrice: 0.70, liquidity: 500 },
        { marketId: 'm3', question: 'C?', yesPrice: 0.20, noPrice: 0.80, liquidity: 500 },
      ],
    });
    sets.set('evt2', {
      eventId: 'evt2',
      eventTitle: 'Invalid event',
      eventSlug: 'invalid',
      isValid: false,
      outcomes: [
        { marketId: 'm4', question: 'D?', yesPrice: 0.80, noPrice: 0.20, liquidity: 500 },
        { marketId: 'm5', question: 'E?', yesPrice: 0.80, noPrice: 0.20, liquidity: 500 },
        { marketId: 'm6', question: 'F?', yesPrice: 0.80, noPrice: 0.20, liquidity: 500 },
      ],
    });

    const result = discovery.toScannerFormat(sets);

    assert.equal(result.size, 1);
    assert.ok(result.has('evt1'));
    assert.ok(!result.has('evt2'));
  });

  it('should return empty map when all sets are invalid', () => {
    const sets = new Map();
    sets.set('evt1', { isValid: false, outcomes: [] });

    const result = discovery.toScannerFormat(sets);
    assert.equal(result.size, 0);
  });

  it('should handle empty input map', () => {
    const result = discovery.toScannerFormat(new Map());
    assert.equal(result.size, 0);
  });

  it('should set negRisk: true on every event in scanner format', () => {
    const sets = new Map();
    sets.set('evt1', {
      eventId: 'evt1',
      eventTitle: 'T',
      eventSlug: 's',
      isValid: true,
      outcomes: [
        { marketId: 'm1', question: 'A?', yesPrice: 0.33, noPrice: 0.67, liquidity: 200 },
        { marketId: 'm2', question: 'B?', yesPrice: 0.33, noPrice: 0.67, liquidity: 200 },
        { marketId: 'm3', question: 'C?', yesPrice: 0.34, noPrice: 0.66, liquidity: 200 },
      ],
    });

    const result = discovery.toScannerFormat(sets);
    assert.equal(result.get('evt1').event.negRisk, true);
  });
});

// =========================================================
// Integration: _buildSet -> getValidSets -> toScannerFormat
// =========================================================

describe('NegRiskDiscovery integration', () => {
  const discovery = makeDiscovery();

  it('should flow from _buildSet through getValidSets to toScannerFormat', () => {
    const event = makeEvent('evt1', 'Primary Election');

    const markets = [
      makeMarket('m1', 0.35, 0.65),
      makeMarket('m2', 0.30, 0.70),
      makeMarket('m3', 0.35, 0.65),
    ];

    const set = discovery._buildSet(event, markets);
    assert.ok(set !== null);

    const sets = new Map();
    sets.set('evt1', set);

    const valid = discovery.getValidSets(sets);
    assert.equal(valid.size, 1);

    const formatted = discovery.toScannerFormat(valid);
    assert.equal(formatted.size, 1);

    const entry = formatted.get('evt1');
    assert.equal(entry.event.id, 'evt1');
    assert.equal(entry.event.title, 'Primary Election');
    assert.equal(entry.markets.length, 3);
  });
});
