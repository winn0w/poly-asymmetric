/**
 * NegRisk Mutual Exclusivity Auto-Discovery
 *
 * Fetches NegRisk-tagged events from Gamma API, builds
 * event -> market -> contract hierarchy, validates mutual
 * exclusivity (sum YES ~ 1.0), and detects changes.
 */

import { PolymarketAPI } from './polymarket-api.js';

export class NegRiskDiscovery {
  constructor(config = {}) {
    this.api = config.api || new PolymarketAPI();
    this.minLegs = config.minLegs || 3;
    this.maxLegs = config.maxLegs || 20;
    this.minLegLiquidity = config.minLegLiquidity || 100;
    // How far from 1.0 the YES sum can be and still count as valid mutual exclusivity
    this.validityThreshold = config.validityThreshold || 0.15;
    // Previous discovery state for change detection
    this._previousSets = new Map();
  }

  /**
   * Discover all active NegRisk mutual exclusivity sets.
   * Returns a Map of eventId -> NegRiskSet objects.
   */
  async discover() {
    const sets = new Map();
    let eventCount = 0;

    for await (const event of this.api.getAllEvents({ limit: 100 }, 10)) {
      if (event.negRisk !== true) continue;

      const markets = event.markets || [];
      if (markets.length < this.minLegs) continue;

      const negRiskSet = this._buildSet(event, markets);
      if (!negRiskSet) continue;

      sets.set(event.id, negRiskSet);
      eventCount++;
    }

    console.log(`[NegRiskDiscovery] Found ${eventCount} NegRisk mutual exclusivity sets`);

    // Detect changes from previous run
    const changes = this._detectChanges(sets);
    this._previousSets = sets;

    return { sets, changes };
  }

  /**
   * Build a NegRiskSet from an event and its markets.
   * Validates mutual exclusivity (sum YES should be close to 1.0).
   */
  _buildSet(event, markets) {
    const outcomes = [];
    let sumYes = 0;
    let sumNo = 0;

    for (const market of markets) {
      const liquidity = Number(market.liquidity || market.liquidityNum) || 0;
      if (liquidity < this.minLegLiquidity) continue;

      let prices = market.outcomePrices;
      if (typeof prices === 'string') {
        try { prices = JSON.parse(prices); } catch { continue; }
      }
      if (!prices || !Array.isArray(prices) || prices.length < 2) continue;

      const yesPrice = parseFloat(prices[0]) || 0;
      const noPrice = parseFloat(prices[1]) || (1 - yesPrice);

      if (yesPrice <= 0 || yesPrice >= 1) continue;

      sumYes += yesPrice;
      sumNo += noPrice;

      outcomes.push({
        marketId: market.id,
        question: market.question,
        yesPrice,
        noPrice,
        liquidity,
      });
    }

    if (outcomes.length < this.minLegs) return null;
    if (outcomes.length > this.maxLegs) return null;

    // Validate mutual exclusivity: sum of YES prices should be close to 1.0
    const deviation = Math.abs(sumYes - 1.0);
    const isValid = deviation <= this.validityThreshold;

    const totalLiquidity = outcomes.reduce((s, o) => s + o.liquidity, 0);

    return {
      eventId: event.id,
      eventTitle: event.title,
      eventSlug: event.slug,
      category: event.category,
      outcomes,
      legCount: outcomes.length,
      sumYes,
      sumNo,
      deviation,
      isValid,
      totalLiquidity,
      discoveredAt: new Date().toISOString(),
    };
  }

  /**
   * Detect new, removed, and changed sets compared to previous discovery.
   */
  _detectChanges(currentSets) {
    const added = [];
    const removed = [];
    const changed = [];

    // Find new and changed sets
    for (const [eventId, current] of currentSets) {
      const previous = this._previousSets.get(eventId);
      if (!previous) {
        added.push(eventId);
        continue;
      }
      // Detect changes: leg count changed, or sum shifted significantly
      if (previous.legCount !== current.legCount ||
          Math.abs(previous.sumYes - current.sumYes) > 0.01) {
        changed.push(eventId);
      }
    }

    // Find removed sets
    for (const eventId of this._previousSets.keys()) {
      if (!currentSets.has(eventId)) {
        removed.push(eventId);
      }
    }

    if (added.length || removed.length || changed.length) {
      console.log(`[NegRiskDiscovery] Changes: +${added.length} new, -${removed.length} removed, ~${changed.length} modified`);
    }

    return { added, removed, changed };
  }

  /**
   * Get valid sets suitable for arbitrage scanning.
   * Filters to only sets where mutual exclusivity holds.
   */
  getValidSets(sets) {
    const valid = new Map();
    for (const [eventId, set] of sets) {
      if (set.isValid) {
        valid.set(eventId, set);
      }
    }
    return valid;
  }

  /**
   * Convert discovered sets into the format expected by market-scanner's
   * _detectNegRiskArbitrage: { event, markets[] } keyed by eventId.
   */
  toScannerFormat(sets) {
    const result = new Map();
    for (const [eventId, set] of sets) {
      if (!set.isValid) continue;
      result.set(eventId, {
        event: {
          id: set.eventId,
          title: set.eventTitle,
          slug: set.eventSlug,
          negRisk: true,
        },
        markets: set.outcomes.map(o => ({
          id: o.marketId,
          question: o.question,
          outcomePrices: [o.yesPrice, o.noPrice],
          liquidityNum: o.liquidity,
        })),
      });
    }
    return result;
  }
}
