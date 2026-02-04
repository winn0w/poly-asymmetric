/**
 * Market Scanner — Layer 1 & 2 of the funnel
 *
 * Layer 1: Event-level filtering (volume, activity)
 * Layer 2: Market-level extreme pricing & disruption detection
 *
 * Outputs: Opportunity candidates for Gemini analysis
 */

import { PolymarketAPI } from './polymarket-api.js';

export class MarketScanner {
  constructor(config, db = null) {
    this.config = config.scanner;
    this.api = new PolymarketAPI(this.config.polymarketGammaBaseUrl);
    this.db = db;

    // In-memory price history for velocity calculation
    // { marketId: [{ timestamp, yesPrice, noPrice }] }
    this.priceHistory = new Map();
  }

  /**
   * Full scan: find all opportunity candidates
   * @returns {Promise<Array<OpportunityCandidate>>}
   */
  async scan() {
    const startTime = Date.now();
    const candidates = [];

    console.log('[Scanner] Starting full scan...');

    // Layer 1: Fetch events meeting volume thresholds
    let eventCount = 0;
    let marketCount = 0;
    let skippedExpiring = 0;
    let skippedLowActivity = 0;
    let skippedPriceTooLow = 0;

    const minExpiryMs = this.config.minDaysToExpiry * 24 * 60 * 60 * 1000;

    for await (const event of this.api.getAllEvents({
      limit: 100,
      order: 'volume24hr',
      ascending: false,
    })) {
      // Check event-level volume
      const eventVolume = Number(event.volume) || 0;

      if (eventVolume < this.config.minEventVolume) {
        continue;
      }

      eventCount++;

      // Layer 2: Scan individual markets within the event
      const markets = event.markets || [];
      for (const market of markets) {
        marketCount++;

        // Skip markets expiring within minDaysToExpiry (prices naturally converge to 0/1)
        const endDate = market.endDate ? new Date(market.endDate) : null;
        if (endDate && (endDate.getTime() - Date.now()) < minExpiryMs) {
          skippedExpiring++;
          continue;
        }

        const opportunity = this._analyzeMarket(market, event);
        if (opportunity) {
          if (opportunity._skippedPriceTooLow) {
            skippedPriceTooLow++;
          } else {
            candidates.push(opportunity);
          }
        }
      }

      // Safety limit
      if (eventCount >= this.config.maxEventsPerScan) break;
    }

    const elapsed = Date.now() - startTime;
    console.log(`[Scanner] Scan complete: ${eventCount} events, ${marketCount} markets → ${candidates.length} candidates (${elapsed}ms)`);
    console.log(`[Scanner] Skipped: ${skippedExpiring} expiring soon, ${skippedPriceTooLow} price too low`);

    // Event-level deduplication: keep only the top-scoring market per event
    // This prevents concentrated risk (e.g., 7 Iran strike dates = same exposure)
    const deduped = this._deduplicateByEvent(candidates);
    const dedupedCount = candidates.length - deduped.length;
    if (dedupedCount > 0) {
      console.log(`[Scanner] Deduped: removed ${dedupedCount} duplicate event markets`);
    }

    // Sort candidates by opportunity score (best first)
    deduped.sort((a, b) => b.opportunityScore - a.opportunityScore);

    return deduped;
  }

  /**
   * Layer 2: Analyze a single market for opportunity signals
   * @returns {OpportunityCandidate|null}
   */
  _analyzeMarket(market, event) {
    const prices = this._parsePrices(market.outcomePrices);
    const outcomes = this._parseOutcomes(market.outcomes);
    if (!prices || prices.length === 0) return null;

    const volume24h = Number(market.volume24hr) || 0;
    const liquidity = Number(market.liquidityNum) || 0;
    const totalVolume = Number(market.volumeNum) || 0;

    // Hard filters
    if (volume24h < this.config.minMarketVolume24h) return null;
    if (liquidity < this.config.minLiquidity) return null;

    // Detect opportunities
    const signals = [];
    let opportunityScore = 0;

    // For binary markets (YES/NO), only analyze the low-priced side
    const isBinaryMarket = prices.length === 2;

    for (let i = 0; i < prices.length; i++) {
      const price = prices[i];
      const outcome = outcomes[i] || `Outcome ${i}`;

      // In binary markets, skip the >50¢ side (it's just the inverse)
      if (isBinaryMarket && price > 0.50) continue;

      // Signal 1: Extreme low pricing — SWEET SPOT only (0.5¢ to 15¢)
      const minPrice = this.config.minPriceForOpportunity || 0.005;
      const maxPrice = this.config.maxPriceForExtremeLow || 0.15;

      if (price >= minPrice && price <= maxPrice) {
        const extremity = 1 - (price / maxPrice); // 0-1, higher = more extreme
        signals.push({
          type: 'extreme_low',
          outcome,
          price,
          extremity,
          description: `${outcome} at ${(price * 100).toFixed(2)}¢ — sweet spot for asymmetric play`,
        });
        opportunityScore += 20 + (extremity * 15);
      }
    }

    // For multi-outcome markets (>2 outcomes), also check moderate underpricing
    if (!isBinaryMarket) {
      for (let i = 0; i < prices.length; i++) {
        const price = prices[i];
        const outcome = outcomes[i] || `Outcome ${i}`;
        const minPrice = this.config.minPriceForOpportunity || 0.005;
        // Moderate underpricing in multi-outcome (15-25¢ range)
        if (price > 0.15 && price <= 0.25 && price >= minPrice) {
          signals.push({
            type: 'moderate_low',
            outcome,
            price,
            description: `${outcome} at ${(price * 100).toFixed(1)}¢ in multi-outcome market — worth evaluating`,
          });
          opportunityScore += 10;
        }
      }
    }

    // Signal 2: Price velocity (disruption detection)
    const velocity = this._calculateVelocity(market);
    if (velocity) {
      if (Math.abs(velocity.change24h) >= this.config.priceVelocityThreshold24h) {
        signals.push({
          type: 'price_disruption',
          change: velocity.change24h,
          direction: velocity.change24h > 0 ? 'up' : 'down',
          description: `Price moved ${(velocity.change24h * 100).toFixed(1)}% in 24h — possible mispricing event`,
        });
        opportunityScore += 30 * Math.min(Math.abs(velocity.change24h) / 0.10, 3);
      }
    }

    // Signal 3: Volume spike relative to liquidity
    const volumeToLiquidity = volume24h / Math.max(liquidity, 1);
    if (volumeToLiquidity > 5) {
      signals.push({
        type: 'volume_spike',
        ratio: volumeToLiquidity,
        description: `24h volume is ${volumeToLiquidity.toFixed(1)}x liquidity — unusual activity`,
      });
      opportunityScore += 10 * Math.min(volumeToLiquidity / 10, 2);
    }

    // No signals? Skip.
    if (signals.length === 0) return null;

    // Categorize the event type for filtering
    const category = this._categorizeEvent(event, market);

    // Apply category weight multiplier
    const categoryWeight = this.config.categoryWeights?.[category] ?? 1.0;
    opportunityScore *= categoryWeight;

    // Signal 4: Keyword scoring — high-uncertainty action words boost score
    const keywordBonus = this._scoreKeywords(event, market);
    if (keywordBonus > 0) {
      opportunityScore += keywordBonus;
      signals.push({
        type: 'keyword_boost',
        bonus: keywordBonus,
        description: `High-uncertainty keywords detected (+${keywordBonus} score)`,
      });
    }

    // Bonus: higher liquidity = more tradeable
    const liquidityBonus = Math.log10(Math.max(liquidity, 1)) * 2;
    opportunityScore += liquidityBonus;

    // Bonus: higher 24h volume = more interesting
    const volumeBonus = Math.log10(Math.max(volume24h, 1)) * 1.5;
    opportunityScore += volumeBonus;

    // Build candidate object
    return {
      // Identifiers
      marketId: market.id,
      conditionId: market.conditionId,
      slug: market.slug,

      // Event context
      eventId: event.id,
      eventTitle: event.title,
      eventSlug: event.slug,
      category,
      categoryWeight,

      // Market details
      marketQuestion: market.question,
      rulesDescription: market.description,
      outcomes,
      currentOdds: Object.fromEntries(outcomes.map((o, i) => [o.toLowerCase(), prices[i]])),

      // Market dynamics
      marketDynamics: {
        volume24hr: volume24h,
        volume1wk: Number(market.volume1wk) || 0,
        totalVolume,
        liquidity,
        priceChange24h: velocity?.change24h || null,
      },

      // Resolution info
      endDate: market.endDate,
      resolutionSource: market.resolutionSource,

      // Opportunity analysis
      signals,
      opportunityScore: Math.round(opportunityScore * 10) / 10,

      // Timestamp
      scannedAt: new Date().toISOString(),
    };
  }

  /**
   * Calculate price velocity from history
   */
  _calculateVelocity(market) {
    const history = this.priceHistory.get(market.id);
    if (!history || history.length < 2) {
      this._recordPrice(market);
      return null;
    }

    const now = Date.now();
    const current = history[history.length - 1];

    // Find price from ~24h ago
    const target24h = now - 24 * 60 * 60 * 1000;
    const past24h = history.reduce((closest, entry) => {
      if (Math.abs(entry.timestamp - target24h) < Math.abs(closest.timestamp - target24h)) {
        return entry;
      }
      return closest;
    }, history[0]);

    const change24h = current.yesPrice - past24h.yesPrice;
    this._recordPrice(market);

    return { change24h };
  }

  /**
   * Record current price for velocity tracking
   */
  _recordPrice(market) {
    const prices = this._parsePrices(market.outcomePrices);
    if (!prices || prices.length === 0) return;

    if (!this.priceHistory.has(market.id)) {
      this.priceHistory.set(market.id, []);
    }

    const history = this.priceHistory.get(market.id);
    history.push({
      timestamp: Date.now(),
      yesPrice: prices[0],
      noPrice: prices[1] || (1 - prices[0]),
    });

    // Keep max 288 entries (~24h at 5min intervals)
    while (history.length > 288) {
      history.shift();
    }
  }

  /**
   * Deduplicate candidates by event — keep only the highest-scoring market per event.
   * Prevents concentrated risk (e.g., 7 Iran strike dates = same underlying exposure).
   */
  _deduplicateByEvent(candidates) {
    const bestByEvent = new Map();
    for (const c of candidates) {
      const key = c.eventId || c.eventTitle;
      if (!key) { bestByEvent.set(c.marketId, c); continue; }
      const existing = bestByEvent.get(key);
      if (!existing || c.opportunityScore > existing.opportunityScore) {
        bestByEvent.set(key, c);
      }
    }
    return [...bestByEvent.values()];
  }

  /**
   * Categorize event for downstream filtering
   */
  _categorizeEvent(event, market) {
    const text = `${event.title} ${market.question}`.toLowerCase();
    if (/bitcoin|btc|eth|crypto|token|coin|solana|doge/.test(text)) return 'crypto';
    if (/president|election|trump|democrat|republican|senate|congress|governor|nominee|vote|ballot/.test(text)) return 'politics';
    if (/premier league|la liga|nba|nfl|super bowl|champion|soccer|football|tennis|cricket|ufc|boxing|medal|olympic/.test(text)) return 'sports';
    if (/tweet|elon|musk|social media|followers|tiktok|youtube|subscriber/.test(text)) return 'social';
    if (/fed chair|interest rate|gdp|inflation|economic|tariff|trade war|recession|employment|jobs report|cpi|ppi/.test(text)) return 'economics';
    if (/iran|ukraine|russia|china|war|strike|military|nato|sanction|ceasefire|invasion|missile|north korea/.test(text)) return 'geopolitics';
    if (/ai |openai|google|apple|tesla|stock|company|ipo|merger|acquisition|sec |fda/.test(text)) return 'tech';
    return 'other';
  }

  /**
   * Keyword scoring — high-uncertainty action words get bonus points
   * HIGH (+15): sudden, binary-outcome geopolitical/legal actions
   * MEDIUM (+8): significant government/legal actions
   * LOW (+3): preliminary actions, less volatile
   */
  _scoreKeywords(event, market) {
    const text = `${event.title} ${market.question} ${market.description || ''}`.toLowerCase();
    let bonus = 0;

    // HIGH uncertainty keywords (+15 each, max 2 counted)
    const high = /\b(nominate|ban|invade|strike|sanction|default|impeach|declare war|emergency|classified)\b/g;
    const highMatches = (text.match(high) || []).length;
    bonus += Math.min(highMatches, 2) * 15;

    // MEDIUM uncertainty keywords (+8 each, max 2 counted)
    const medium = /\b(approve|reject|pass bill|resign|arrest|indict|summit|negotiate)\b/g;
    const medMatches = (text.match(medium) || []).length;
    bonus += Math.min(medMatches, 2) * 8;

    // LOW uncertainty keywords (+3 each, max 3 counted)
    const low = /\b(announce|propose|investigate|review|delay)\b/g;
    const lowMatches = (text.match(low) || []).length;
    bonus += Math.min(lowMatches, 3) * 3;

    return bonus;
  }

  _parsePrices(pricesStr) {
    try {
      if (Array.isArray(pricesStr)) return pricesStr.map(Number);
      return JSON.parse(pricesStr).map(Number);
    } catch { return null; }
  }

  _parseOutcomes(outcomesStr) {
    try {
      if (Array.isArray(outcomesStr)) return outcomesStr;
      return JSON.parse(outcomesStr);
    } catch { return ['Yes', 'No']; }
  }

  pruneHistory(maxAgeMs = 48 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [marketId, history] of this.priceHistory) {
      const filtered = history.filter(e => e.timestamp > cutoff);
      if (filtered.length === 0) {
        this.priceHistory.delete(marketId);
      } else {
        this.priceHistory.set(marketId, filtered);
      }
    }
  }
}
