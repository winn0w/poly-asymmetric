/**
 * Market Scanner v3 — Five candidate types
 *
 * Layer 1: Event-level filtering (volume, activity)
 * Layer 2: Market-level signals + risk filtering
 * Layer 3: NegRisk arbitrage scanning
 *
 * Five output streams:
 *   0. negrisk_arb    — Dutch book arbitrage (no LLM needed)
 *   1. black_swan     — High-certainty reversal (buy NO)
 *   2. multi_outcome  — Distribution divergence in multi-option events
 *   3. short_low      — Overpriced low-probability contracts (sell YES)
 *   4. breakout       — News-driven fundamental shift (buy YES)
 */

import { PolymarketAPI } from './polymarket-api.js';
import { calculateWashRisk } from '../risk/wash-detector.js';
import { assessOracleRisk } from '../risk/oracle-risk.js';

export class MarketScanner {
  constructor(config, db = null) {
    this.config = config.scanner;
    this.analyzerConfig = config.analyzer || {};
    this.api = new PolymarketAPI(this.config.polymarketGammaBaseUrl);
    this.db = db;
    this.priceHistory = new Map();
  }

  /**
   * Full scan: find all opportunity candidates across five streams
   */
  async scan() {
    const startTime = Date.now();

    const candidates = [];       // Stream 1: black_swan
    const multiOutcomeBundles = []; // Stream 2: multi_outcome
    const shortLowCandidates = [];  // Stream 3: short_low
    const breakoutCandidates = [];  // Stream 4: breakout (needs news trigger)
    const negRiskCandidates = [];   // Stream 0: negrisk_arb

    console.log('[Scanner] Starting v3 full scan...');

    let eventCount = 0;
    let marketCount = 0;
    let stats = { 
      skippedExpiring: 0, 
      skippedTooFar: 0, 
      skippedNumerical: 0,
      skippedWashRisk: 0,
      skippedOracleRisk: 0,
    };

    const minExpiryMs = this.config.minDaysToExpiry * 86400000;
    const maxExpiryMs = (this.config.maxDaysToExpiry || 365) * 86400000;

    // Collect NegRisk events separately
    const negRiskEvents = new Map();

    for await (const event of this.api.getAllEvents({
      limit: 100,
      order: 'volume24hr',
      ascending: false,
    })) {
      const eventVolume = Number(event.volume) || 0;
      if (eventVolume < this.config.minEventVolume) continue;

      eventCount++;
      const markets = event.markets || [];
      const validMarkets = [];

      // Check if this is a NegRisk event (multi-outcome with mutual exclusivity)
      const isNegRiskEvent = event.negRisk === true;
      if (isNegRiskEvent) {
        negRiskEvents.set(event.id, { event, markets: [] });
      }

      for (const market of markets) {
        marketCount++;

        // --- Basic filters ---
        const endDate = market.endDate ? new Date(market.endDate) : null;
        const msToExpiry = endDate ? (endDate.getTime() - Date.now()) : null;

        if (msToExpiry !== null && msToExpiry < minExpiryMs) {
          stats.skippedExpiring++;
          continue;
        }
        if (msToExpiry !== null && msToExpiry > maxExpiryMs) {
          stats.skippedTooFar++;
          continue;
        }

        const liquidity = Number(market.liquidityNum) || 0;
        if (liquidity < this.config.minLiquidity) continue;

        // Skip numerical predictions
        if (this.config.skipNumericalPredictions && this._isNumericalPrediction(market)) {
          stats.skippedNumerical++;
          continue;
        }

        // Calculate risk scores
        const washRisk = calculateWashRisk({
          volume24h: market.volume24hr,
          liquidity,
          category: this._categorizeEvent(event, market),
          daysToExpiry: msToExpiry ? Math.round(msToExpiry / 86400000) : null,
          currentOdds: this._parsePricesAsOdds(market),
        });

        if (washRisk > (this.config.maxWashRiskScore || 0.6)) {
          stats.skippedWashRisk++;
          continue;
        }

        const oracleRisk = assessOracleRisk({
          title: event.title,
          description: market.description,
          category: this._categorizeEvent(event, market),
          resolutionSource: market.resolutionSource,
        });

        if (oracleRisk > (this.analyzerConfig.maxOracleRisk || 0.7)) {
          stats.skippedOracleRisk++;
          continue;
        }

        // Build market object with risk scores
        const marketObj = {
          ...market,
          washRisk,
          oracleRisk,
          category: this._categorizeEvent(event, market),
          daysToExpiry: msToExpiry ? Math.round(msToExpiry / 86400000) : null,
        };

        validMarkets.push(marketObj);

        // Add to NegRisk event if applicable
        if (negRiskEvents.has(event.id)) {
          negRiskEvents.get(event.id).markets.push(marketObj);
        }

        // --- Stream 1: Black Swan (high-certainty reversal) ---
        const blackSwan = this._detectBlackSwan(marketObj, event);
        if (blackSwan) candidates.push(blackSwan);

        // --- Stream 3: Short Low (overpriced low-probability) ---
        const shortLow = this._detectShortLow(marketObj, event);
        if (shortLow) shortLowCandidates.push(shortLow);

        // --- Stream 4: Breakout candidates (all low-price contracts for news check) ---
        const breakout = this._detectBreakoutCandidate(marketObj, event);
        if (breakout) breakoutCandidates.push(breakout);
      }

      // --- Stream 2: Multi-Outcome Bundles ---
      if (validMarkets.length >= (this.config.multiOutcomeMinMarkets || 3)) {
        const bundle = this._buildEventBundle(event, validMarkets);
        if (bundle) multiOutcomeBundles.push(bundle);
      }

      if (eventCount >= this.config.maxEventsPerScan) break;
    }

    // --- Stream 0: NegRisk Arbitrage ---
    for (const [eventId, { event, markets }] of negRiskEvents) {
      if (markets.length < 3) continue;
      const arb = this._detectNegRiskArbitrage(event, markets);
      if (arb) negRiskCandidates.push(arb);
    }

    const elapsed = Date.now() - startTime;

    // Sort by score
    candidates.sort((a, b) => b.opportunityScore - a.opportunityScore);
    multiOutcomeBundles.sort((a, b) => b.bundleScore - a.bundleScore);
    shortLowCandidates.sort((a, b) => b.opportunityScore - a.opportunityScore);
    breakoutCandidates.sort((a, b) => b.opportunityScore - a.opportunityScore);
    negRiskCandidates.sort((a, b) => b.arbProfit - a.arbProfit);

    console.log(`[Scanner] ${elapsed}ms | ${eventCount} events, ${marketCount} markets`);
    console.log(`[Scanner] Results: ${negRiskCandidates.length} negrisk, ${candidates.length} black_swan, ${multiOutcomeBundles.length} multi, ${shortLowCandidates.length} short_low, ${breakoutCandidates.length} breakout`);
    console.log(`[Scanner] Skipped: ${stats.skippedExpiring} expiring, ${stats.skippedTooFar} far, ${stats.skippedNumerical} numerical, ${stats.skippedWashRisk} wash, ${stats.skippedOracleRisk} oracle`);

    // Deduplicate cross-stream candidates
    const dedupedBreakout = this._deduplicateCandidates(shortLowCandidates, breakoutCandidates);

    return {
      negRiskCandidates,
      candidates,           // black_swan
      multiOutcomeBundles,  // multi_outcome
      shortLowCandidates,   // short_low
      breakoutCandidates: dedupedBreakout,   // breakout (deduped)
    };
  }

  // =====================================================
  // Stream 0: NegRisk Arbitrage
  // =====================================================

  _detectNegRiskArbitrage(event, markets) {
    if (markets.length < 3) return null;

    // CRITICAL: Skip crypto price predictions (user requirement)
    const title = (event.title || '').toLowerCase();
    const cryptoPricePattern = /\b(bitcoin|btc|eth|ethereum|sol|solana|crypto|xrp|doge|bnb|ada|avax|matic|ltc|atom)\b.*\b(price|hit|reach)\b/i;
    if (cryptoPricePattern.test(title) || /what\s+price\s+will/i.test(title)) {
      return null;
    }

    // Calculate sum of YES prices (should equal ~1.0)
    let sumYes = 0;
    let sumNo = 0;
    const outcomes = [];

    for (const market of markets) {
      if ((Number(market.liquidityNum) || 0) < (this.config.negRiskMinLegLiquidity || 100)) continue;

      const prices = this._parsePrices(market.outcomePrices);
      if (!prices || prices.length < 2) continue;

      const yesPrice = prices[0];
      const noPrice = prices[1] || (1 - yesPrice);

      sumYes += yesPrice;
      sumNo += noPrice;

      outcomes.push({
        marketId: market.id,
        question: market.question,
        yesPrice,
        noPrice,
        liquidity: Number(market.liquidityNum) || 0,
      });
    }

    const maxLegs = this.config.negRiskMaxLegs || 20;
    if (outcomes.length > maxLegs) return null; // Too many legs = unreliable

    // CRITICAL: Validate this is actually a NegRisk event (mutually exclusive outcomes)
    // Real NegRisk: sumYes should be close to 1.0 (typically 1.02-1.15 with overround)
    // Fake NegRisk: sumYes >> 1.0 (independent YES/NO questions bundled together)
    if (sumYes > 1.5) {
      // This is NOT a real NegRisk event - outcomes are not mutually exclusive
      return null;
    }

    // Calculate overround and arbitrage opportunity
    const overround = sumYes - 1.0;  // Positive = sell all YES profitable
    const underround = 1.0 - sumNo;   // Positive = buy all NO profitable

    // Polymarket fees: ~2% on winning side + ~0.5% NegRisk conversion
    const fees = 0.025;

    // Check for arbitrage
    let arbProfit = 0;
    let arbType = null;

    if (sumNo < 1.0 - fees) {
      // Buy all NOs for less than $1, guaranteed $1 payout
      arbProfit = 1.0 - sumNo - fees;
      arbType = 'buy_all_no';
    } else if (overround > fees) {
      // Overround: can sell all YES and profit
      arbProfit = overround - fees;
      arbType = 'sell_overround';
    }

    const minArb = this.config.negRiskMinOverround || 0.025;
    if (arbProfit < minArb) return null;

    // Check total liquidity
    const totalLiquidity = outcomes.reduce((s, o) => s + o.liquidity, 0);
    if (totalLiquidity < (this.config.negRiskMinDepth || 500)) return null;

    return {
      candidateType: 'negrisk_arb',
      eventId: event.id,
      eventTitle: event.title,
      eventSlug: event.slug,
      outcomes,
      marketCount: outcomes.length,
      sumYes,
      sumNo,
      overround,
      arbProfit,
      arbType,
      totalLiquidity,
      scannedAt: new Date().toISOString(),
    };
  }

  // =====================================================
  // Stream 1: Black Swan Detection
  // =====================================================

  _detectBlackSwan(market, event) {
    const prices = this._parsePrices(market.outcomePrices);
    if (!prices || prices.length !== 2) return null;

    const yesPrice = prices[0];
    const noPrice = prices[1] || (1 - yesPrice);

    // CRITICAL: Skip effectively settled markets (YES >= 99% means already resolved/certain)
    if (yesPrice >= 0.99) return null;

    const minYes = this.config.blackSwanMinYesPrice || 0.85;
    const maxNo = this.config.blackSwanMaxNoPrice || 0.20;

    if (yesPrice < minYes || noPrice > maxNo) return null;

    const volume24h = Number(market.volume24hr) || 0;
    if (volume24h < this.config.minMarketVolume24h) return null;

    const category = market.category || this._categorizeEvent(event, market);
    const categoryWeight = this.config.categoryWeights?.[category] ?? 1.0;
    const daysToExpiry = market.daysToExpiry || 30;

    let opportunityScore = 0;
    opportunityScore += (yesPrice - 0.80) * 100;
    opportunityScore += Math.min(daysToExpiry / 30, 3) * 10;
    opportunityScore *= categoryWeight;
    opportunityScore += this._scoreKeywords(event, market);

    const signals = [{
      type: 'black_swan',
      yesPrice,
      noPrice,
      daysToExpiry,
      description: `YES at ${(yesPrice * 100).toFixed(1)}¢, NO at ${(noPrice * 100).toFixed(1)}¢ — ${daysToExpiry}d to expiry. Reversal = ${Math.round(1/noPrice)}x`,
    }];

    return this._buildCandidate(market, event, {
      candidateType: 'black_swan',
      signals,
      opportunityScore: Math.round(opportunityScore * 10) / 10,
      category,
      categoryWeight,
    });
  }

  // =====================================================
  // Stream 3: Short Low (Overpriced Low-Probability)
  // =====================================================

  _detectShortLow(market, event) {
    const prices = this._parsePrices(market.outcomePrices);
    if (!prices || prices.length < 2) return null;

    const yesPrice = prices[0];
    
    // Only low-price contracts (< 10¢)
    if (yesPrice >= 0.10 || yesPrice < 0.005) return null;

    const volume24h = Number(market.volume24hr) || 0;
    if (volume24h < this.config.minMarketVolume24h) return null;

    // Don't short contracts close to expiry (natural convergence)
    const daysToExpiry = market.daysToExpiry;
    if (daysToExpiry !== null && daysToExpiry < 7) return null;

    const category = market.category || this._categorizeEvent(event, market);
    
    // Sports have 45% wash rate, skip for shorting
    if (category === 'sports') return null;

    const categoryWeight = this.config.categoryWeights?.[category] ?? 1.0;

    // Per-category base rates for sub-10¢ contracts
    const SHORT_LOW_BASE_RATES = {
      politics: 0.003,
      geopolitics: 0.002,
      economics: 0.003,
      tech: 0.005,
      entertainment: 0.008,
      crypto: 0.010,
      sports: 0.010,
      social: 0.008,
      other: 0.004,
    };
    const baseRate = this.config.shortLowBaseRates?.[category] || SHORT_LOW_BASE_RATES[category] || 0.004;
    const impliedOverpricing = yesPrice - baseRate;

    let opportunityScore = 0;
    opportunityScore += impliedOverpricing * 200;  // Higher overpricing = better
    opportunityScore += Math.min(daysToExpiry || 30, 60) / 10;  // Longer = more decay
    opportunityScore *= categoryWeight;

    const signals = [{
      type: 'short_low',
      yesPrice,
      impliedOverpricing,
      daysToExpiry,
      description: `YES at ${(yesPrice * 100).toFixed(2)}¢ vs ~${(baseRate * 100).toFixed(1)}% base rate — ${((impliedOverpricing) * 100).toFixed(1)}% overpriced`,
    }];

    return this._buildCandidate(market, event, {
      candidateType: 'short_low',
      signals,
      opportunityScore: Math.round(opportunityScore * 10) / 10,
      category,
      categoryWeight,
      impliedOverpricing,
    });
  }

  // =====================================================
  // Stream 4: Breakout Candidate (for news-driven analysis)
  // =====================================================

  _detectBreakoutCandidate(market, event) {
    const prices = this._parsePrices(market.outcomePrices);
    if (!prices || prices.length < 2) return null;

    const yesPrice = prices[0];
    
    // Only low-price contracts that could break out
    if (yesPrice >= 0.15 || yesPrice < 0.005) return null;

    const volume24h = Number(market.volume24hr) || 0;
    const liquidity = Number(market.liquidityNum) || 0;

    // Need decent liquidity for breakout trades
    if (liquidity < this.config.minLiquidity * 1.5) return null;

    const category = market.category || this._categorizeEvent(event, market);
    const categoryWeight = this.config.categoryWeights?.[category] ?? 1.0;

    // Base score on potential upside and category
    let opportunityScore = 0;
    opportunityScore += (0.15 - yesPrice) * 100;  // Lower price = more upside
    opportunityScore *= categoryWeight;
    opportunityScore += this._scoreKeywords(event, market);

    const signals = [{
      type: 'breakout_candidate',
      yesPrice,
      description: `Low price ${(yesPrice * 100).toFixed(2)}¢ with potential for news-driven breakout`,
    }];

    return this._buildCandidate(market, event, {
      candidateType: 'breakout',
      signals,
      opportunityScore: Math.round(opportunityScore * 10) / 10,
      category,
      categoryWeight,
    });
  }

  // =====================================================
  // Stream 2: Multi-Outcome Event Bundles
  // =====================================================

  _buildEventBundle(event, validMarkets) {
    const category = this._categorizeEvent(event, validMarkets[0] || {});
    const categoryWeight = this.config.categoryWeights?.[category] ?? 1.0;

    const subMarkets = [];
    for (const market of validMarkets.slice(0, this.config.multiOutcomeMaxAnalyze || 15)) {
      const prices = this._parsePrices(market.outcomePrices);
      if (!prices || prices.length === 0) continue;

      subMarkets.push({
        marketId: market.id,
        question: market.question,
        yesPrice: prices[0],
        noPrice: prices[1] || (1 - prices[0]),
        volume24h: Number(market.volume24hr) || 0,
        liquidity: Number(market.liquidityNum) || 0,
        washRisk: market.washRisk,
        oracleRisk: market.oracleRisk,
      });
    }

    if (subMarkets.length < (this.config.multiOutcomeMinMarkets || 3)) return null;

    let bundleScore = subMarkets.length * 5;

    // Count neglected answers
    const avgVolume = subMarkets.reduce((s, m) => s + m.volume24h, 0) / subMarkets.length;
    let neglectedCount = 0;
    for (const m of subMarkets) {
      if (m.yesPrice <= 0.10 && m.volume24h < avgVolume * 0.3) {
        neglectedCount++;
      }
    }
    bundleScore += neglectedCount * 10;
    bundleScore *= categoryWeight;

    const endDate = validMarkets[0]?.endDate ? new Date(validMarkets[0].endDate) : null;
    const daysToExpiry = endDate ? Math.max(0, (endDate.getTime() - Date.now()) / 86400000) : 30;
    bundleScore += Math.min(daysToExpiry / 30, 3) * 5;

    return {
      candidateType: 'multi_outcome',
      eventId: event.id,
      eventTitle: event.title,
      eventSlug: event.slug,
      category,
      categoryWeight,
      subMarkets,
      marketCount: subMarkets.length,
      neglectedCount,
      totalLiquidity: subMarkets.reduce((s, m) => s + m.liquidity, 0),
      totalVolume24h: subMarkets.reduce((s, m) => s + m.volume24h, 0),
      daysToExpiry: Math.round(daysToExpiry),
      bundleScore: Math.round(bundleScore * 10) / 10,
      scannedAt: new Date().toISOString(),
    };
  }

  // =====================================================
  // Cross-Stream Deduplication
  // =====================================================

  /**
   * Deduplicate candidates across streams.
   * Priority: negrisk_arb > black_swan > short_low > multi_outcome > breakout
   * When the same market appears in multiple streams, keep only the highest priority.
   */
  _deduplicateCandidates(shortLowCandidates, breakoutCandidates) {
    const shortLowIds = new Set(shortLowCandidates.map(c => c.marketId));
    // Remove breakout candidates that already appear in short_low
    const dedupedBreakout = breakoutCandidates.filter(c => !shortLowIds.has(c.marketId));
    const removed = breakoutCandidates.length - dedupedBreakout.length;
    if (removed > 0) {
      console.log(`[Scanner] Dedup: removed ${removed} breakout candidates already in short_low`);
    }
    return dedupedBreakout;
  }

  // =====================================================
  // Helpers
  // =====================================================

  _buildCandidate(market, event, extra) {
    const prices = this._parsePrices(market.outcomePrices);
    const outcomes = this._parseOutcomes(market.outcomes);
    const volume24h = Number(market.volume24hr) || 0;
    const liquidity = Number(market.liquidityNum) || 0;

    return {
      marketId: market.id,
      conditionId: market.conditionId,
      slug: market.slug,
      eventId: event.id,
      eventTitle: event.title,
      eventSlug: event.slug,
      marketQuestion: market.question,
      rulesDescription: market.description,
      outcomes,
      currentOdds: Object.fromEntries(outcomes.map((o, i) => [o.toLowerCase(), prices?.[i] ?? 0])),
      marketDynamics: { volume24hr: volume24h, liquidity, totalVolume: Number(market.volumeNum) || 0 },
      endDate: market.endDate,
      daysToExpiry: market.daysToExpiry,
      resolutionSource: market.resolutionSource,
      washRisk: market.washRisk,
      oracleRisk: market.oracleRisk,
      scannedAt: new Date().toISOString(),
      ...extra,
    };
  }

  _parsePricesAsOdds(market) {
    const prices = this._parsePrices(market.outcomePrices);
    if (!prices) return {};
    return { yes: prices[0], no: prices[1] || (1 - prices[0]) };
  }

  _isNumericalPrediction(market) {
    const q = (market.question || '').toLowerCase();
    const title = (market.groupItemTitle || '').toLowerCase();
    const combined = q + ' ' + title;
    
    // Skip all numerical price predictions
    if (/\$[\d,.]+/.test(combined) && /\b(above|below|over|under|higher|lower|reach|exceed)\b/.test(combined)) return true;
    if (/\d+(\.\d+)?%/.test(combined) && /\b(above|below|rate|cpi|gdp|inflation)\b/.test(combined)) return true;
    
    // CRITICAL: Skip ALL crypto price predictions (user requirement)
    const cryptoKeywords = /\b(btc|bitcoin|eth|ethereum|sol|solana|xrp|ripple|doge|dogecoin|bnb|ada|cardano|avax|matic|polygon|link|chainlink|dot|polkadot|uni|uniswap|ltc|litecoin|atom|cosmos|near|apt|aptos|sui|arb|arbitrum|op|optimism|pepe|shib|meme|crypto|cryptocurrency)\b/;
    const priceKeywords = /\b(price|hit|reach|above|below|over|under|dip|pump|dump|moon|ath|all.time.high|floor|ceiling|target|level|\$\d)/;
    
    if (cryptoKeywords.test(combined) && priceKeywords.test(combined)) return true;
    
    // Also skip "What price will X hit" patterns for crypto
    if (/what\s+price\s+will\s+.*(bitcoin|btc|eth|ethereum|sol|solana|crypto)/i.test(combined)) return true;
    
    return false;
  }

  _categorizeEvent(event, market) {
    const text = `${event.title} ${market.question || ''}`.toLowerCase();
    if (/bitcoin|btc|eth|crypto|token|coin|solana|doge/.test(text)) return 'crypto';
    if (/president|election|trump|democrat|republican|senate|congress|governor|nominee|vote|ballot/.test(text)) return 'politics';
    if (/premier league|la liga|nba|nfl|super bowl|champion|soccer|football|tennis|cricket|ufc|boxing|medal|olympic/.test(text)) return 'sports';
    if (/tweet|elon|musk|social media|followers|tiktok|youtube|subscriber/.test(text)) return 'social';
    if (/fed chair|interest rate|gdp|inflation|economic|tariff|trade war|recession|employment|jobs report|cpi|ppi/.test(text)) return 'economics';
    if (/iran|ukraine|russia|china|war|strike|military|nato|sanction|ceasefire|invasion|missile|north korea/.test(text)) return 'geopolitics';
    if (/ai |openai|google|apple|tesla|stock|company|ipo|merger|acquisition|sec |fda/.test(text)) return 'tech';
    if (/oscar|grammy|emmy|award|movie|film|album|song|celebrity/.test(text)) return 'entertainment';
    return 'other';
  }

  _scoreKeywords(event, market) {
    const text = `${event.title} ${market.question || ''} ${market.description || ''}`.toLowerCase();
    let bonus = 0;
    const high = /\b(nominate|ban|invade|strike|sanction|default|impeach|declare war|emergency|classified)\b/g;
    bonus += Math.min((text.match(high) || []).length, 2) * 15;
    const medium = /\b(approve|reject|pass bill|resign|arrest|indict|summit|negotiate)\b/g;
    bonus += Math.min((text.match(medium) || []).length, 2) * 8;
    const low = /\b(announce|propose|investigate|review|delay)\b/g;
    bonus += Math.min((text.match(low) || []).length, 3) * 3;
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
      if (filtered.length === 0) this.priceHistory.delete(marketId);
      else this.priceHistory.set(marketId, filtered);
    }
  }
}
