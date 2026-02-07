/**
 * Position Control Module v2
 * 
 * Enforces risk limits BEFORE opening any trade.
 * These are HARD limits that cannot be bypassed.
 * 
 * Based on research report (2026-02-05):
 * - Polymarket standard markets: 0% trading fees!
 * - Real cost: bid-ask spread (1-3%)
 * - Fractional Kelly sizing
 * - Probability shrinkage toward market
 */

// Default limits (can be overridden by config)
const DEFAULT_LIMITS = {
  maxExposurePct: 0.50,      // 50% of capital - aligned with config ($5,000 on $10k)
  maxStrategyPct: 0.25,      // 25% per strategy - NO EXCEPTIONS
  maxPositions: 20,          // Total open positions (was 25)
  maxEventPositions: 3,      // Max positions per event
  maxEventExposurePct: 0.05,  // 5% of capital per event
  maxCategoryExposurePct: 0.15, // 15% per category ($1,500 on $10k)
  minEV: 0.03,               // 3% minimum EV after spread
  minConfidence: 0.50,       // 50% minimum confidence
  spreadPct: 0.02,           // 2% bid-ask spread (actual cost!)
  cooldownHours: 4,          // Hours before re-entering same market
  tiltCooldownHours: 2,      // Hours after 3 consecutive losses
  tiltLossStreak: 3,         // Losses to trigger tilt cooldown
  kellyFraction: 0.25,       // Quarter-Kelly (conservative)
  shrinkageAlpha: 0.45,      // Shrinkage toward market price
  dailyLossLimitPct: 0.05,   // 5% daily loss circuit breaker
  minPositionSizePct: 0.0025, // 0.25% of capital minimum position
};

// Stream-specific limits (all must respect 25% cap)
const STREAM_LIMITS = {
  negrisk_arb:   { maxPositions: 8,  maxExposurePct: 0.25, kellyFraction: 0.50 },
  black_swan:    { maxPositions: 8,  maxExposurePct: 0.25, kellyFraction: 0.25 },
  short_low:     { maxPositions: 5,  maxExposurePct: 0.10, kellyFraction: 0.25 },
  multi_outcome: { maxPositions: 4,  maxExposurePct: 0.15, kellyFraction: 0.25 },
  breakout:      { maxPositions: 3,  maxExposurePct: 0.10, kellyFraction: 0.20 },
  standard:      { maxPositions: 5,  maxExposurePct: 0.10, kellyFraction: 0.25 },
};

// Stream-specific EV/edge thresholds (replaces unified minEV + hardcoded edge check)
const STREAM_THRESHOLDS = {
  negrisk_arb:   { minEV: 0.005, minEdge: 0.01 },  // Arb = guaranteed, minimal thresholds
  short_low:     { minEV: 0.01,  minEdge: 0.02 },   // Thin-margin by design
  black_swan:    { minEV: 0.03,  minEdge: 0.05 },   // Keep current
  multi_outcome: { minEV: 0.03,  minEdge: 0.04 },   // Slightly relaxed
  breakout:      { minEV: 0.03,  minEdge: 0.05 },   // Keep current
  standard:      { minEV: 0.03,  minEdge: 0.05 },   // Keep current
};

/**
 * Calculate effective capital based on NAV and drawdown floors.
 *
 * - Uses current NAV as base
 * - Floor at 80% of high-water mark (prevents over-shrinking during drawdowns)
 * - Absolute floor at 50% of initial capital (never below $5k on $10k start)
 *
 * @param {number} nav - Current net asset value
 * @param {number} highWaterMark - Peak NAV achieved
 * @param {number} initialCapital - Starting capital
 * @returns {Object} { effectiveCapital, nav, floor, reason }
 */
export function getEffectiveCapital(nav, highWaterMark, initialCapital) {
  const hwmFloor = highWaterMark * 0.8;
  const absoluteFloor = initialCapital * 0.5;

  let effectiveCapital = nav;
  let floor = 'nav';
  let reason = `NAV $${nav.toFixed(0)}`;

  if (effectiveCapital < hwmFloor && hwmFloor > absoluteFloor) {
    effectiveCapital = hwmFloor;
    floor = 'hwm';
    reason = `HWM floor $${hwmFloor.toFixed(0)} (80% of $${highWaterMark.toFixed(0)})`;
  }
  if (effectiveCapital < absoluteFloor) {
    effectiveCapital = absoluteFloor;
    floor = 'absolute';
    reason = `Absolute floor $${absoluteFloor.toFixed(0)} (50% of $${initialCapital.toFixed(0)})`;
  }

  return { effectiveCapital, nav, floor, reason };
}

/**
 * Shrink AI probability toward market price
 * Reduces overconfidence bias (LLMs overestimate by 20-60%)
 * 
 * @param {number} aiProbability - AI estimated probability
 * @param {number} marketPrice - Market price (implied probability)
 * @param {number} alpha - Shrinkage factor (0.45 = more weight on AI, 0.55 on market)
 * @returns {number} Adjusted probability
 */
export function shrinkProbability(aiProbability, marketPrice, alpha = DEFAULT_LIMITS.shrinkageAlpha, side = 'buy_yes') {
  // For buy_no (Short Low), use minimal shrinkage
  // Rationale: AI estimates P(NO) ≈ 99.6% for low-price YES contracts
  // This is reasonable - we're betting on "nothing happens"
  // Aggressive shrinkage destroys the edge unfairly
  const effectiveAlpha = side === 'buy_no' ? 0.75 : alpha;  // 75% AI weight for buy_no vs 45% for buy_yes
  
  const adjusted = effectiveAlpha * aiProbability + (1 - effectiveAlpha) * marketPrice;
  
  // Additional discount for high YES probabilities (>70%)
  // But NOT for buy_no (Short Low) - high P(NO) is expected and reasonable
  if (side === 'buy_yes' && aiProbability > 0.70) {
    return adjusted * 0.90; // 10% haircut for overconfident YES bets
  }
  
  return adjusted;
}

/**
 * Calculate EV with realistic costs
 * 
 * CORRECTED: Polymarket has 0% trading fees!
 * Real cost is bid-ask spread (typically 1-3%)
 * 
 * @param {number} ourProbability - Our estimated probability (0-1)
 * @param {number} marketPrice - Current market price (0-1)
 * @param {number} spreadPct - Bid-ask spread (default 2%)
 * @returns {Object} { ev, evPct, effectiveCost, edge }
 */
export function calculateEV(ourProbability, marketPrice, spreadPct = DEFAULT_LIMITS.spreadPct) {
  // Effective cost = market price + half the spread (crossing the spread)
  const effectiveCost = marketPrice + (spreadPct / 2);
  
  // Revenue if win = $1 - half the spread (selling back)
  const effectiveRevenue = 1.0 - (spreadPct / 2);
  
  const netProfit = effectiveRevenue - effectiveCost;  // Win case
  const netLoss = effectiveCost;                        // Lose case
  
  const ev = ourProbability * netProfit - (1 - ourProbability) * netLoss;
  const evPct = effectiveCost > 0 ? ev / effectiveCost : 0;
  
  // Raw edge = our probability - market probability
  const edge = ourProbability - marketPrice;
  
  return { 
    ev, 
    evPct, 
    effectiveCost,
    effectiveRevenue,
    netProfit, 
    netLoss,
    edge,
    breakeven: effectiveCost / effectiveRevenue,
    minProbabilityForProfit: effectiveCost / (effectiveCost + effectiveRevenue),
  };
}

/**
 * Kelly Criterion for position sizing
 * Using fractional Kelly for safety
 * 
 * Full Kelly has 33% chance of halving bankroll before doubling!
 * 
 * @param {number} probability - Our probability estimate
 * @param {number} marketPrice - Market price
 * @param {number} kellyFraction - Fraction of full Kelly (0.25 = quarter-Kelly)
 * @returns {number} Bet fraction (0-1)
 */
export function kellySize(probability, marketPrice, kellyFraction = DEFAULT_LIMITS.kellyFraction) {
  // Simplified Kelly for binary prediction markets:
  // f* = (p - marketPrice) / (1 - marketPrice)
  // where p = our probability, and payoff is 1:odds
  
  const edge = probability - marketPrice;
  if (edge <= 0) return 0;
  
  const odds = (1 - marketPrice) / marketPrice; // Implied odds
  const fullKelly = (probability * (odds + 1) - 1) / odds;
  
  // Clamp and apply fraction
  const fractionalKelly = Math.max(0, Math.min(fullKelly, 1)) * kellyFraction;
  
  return fractionalKelly;
}

/**
 * Calculate position size based on EV, confidence, and Kelly
 * @param {number} ourProbability - Our probability estimate
 * @param {number} marketPrice - Market price
 * @param {number} confidence - Confidence level (0-1)
 * @param {number} capital - Total capital
 * @param {string} streamType - Stream type for specific limits
 * @returns {Object} { size, tier, kelly, reason }
 */
export function calculatePositionSize(ourProbability, marketPrice, confidence, capital, streamType = 'standard', side = 'buy_yes') {
  const limits = { ...DEFAULT_LIMITS };
  const streamLimits = STREAM_LIMITS[streamType] || STREAM_LIMITS.standard;

  // Apply shrinkage to reduce overconfidence
  const adjustedProb = shrinkProbability(ourProbability, marketPrice, DEFAULT_LIMITS.shrinkageAlpha, side);
  
  // Calculate EV
  const { evPct, edge } = calculateEV(adjustedProb, marketPrice);
  
  // Below thresholds = no trade (stream-specific EV/edge thresholds)
  const thresholds = STREAM_THRESHOLDS[streamType] || STREAM_THRESHOLDS.standard;
  if (evPct < thresholds.minEV) {
    return { size: 0, tier: 'REJECTED', kelly: 0, reason: `EV ${(evPct*100).toFixed(1)}% < ${(thresholds.minEV*100)}% (${streamType})` };
  }
  if (confidence < limits.minConfidence) {
    return { size: 0, tier: 'REJECTED', kelly: 0, reason: `Confidence ${(confidence*100).toFixed(0)}% < ${(limits.minConfidence*100)}%` };
  }
  if (edge < thresholds.minEdge) {
    return { size: 0, tier: 'REJECTED', kelly: 0, reason: `Edge ${(edge*100).toFixed(1)}% < ${(thresholds.minEdge*100)}% (${streamType})` };
  }
  
  // Calculate Kelly size
  const kellyFraction = streamLimits.kellyFraction || limits.kellyFraction;
  const kellyBet = kellySize(adjustedProb, marketPrice, kellyFraction);
  
  // Determine tier and cap
  let tier, maxPct;
  if (evPct >= 0.12 && confidence >= 0.65) {
    tier = 'HIGH';
    maxPct = 0.03;  // 3% max ($300 on $10k)
  } else if (evPct >= 0.05 && confidence >= 0.55) {
    tier = 'STANDARD';
    maxPct = 0.02;  // 2% max ($200 on $10k)
  } else {
    tier = 'LOW';
    maxPct = 0.01;  // 1% max ($100 on $10k)
  }
  
  // Final size is minimum of Kelly and tier cap
  const kellySizeValue = kellyBet * capital;
  const capSize = maxPct * capital;
  const finalSize = Math.min(kellySizeValue, capSize);

  // Minimum position size check (percentage-based)
  const minSize = (limits.minPositionSizePct || 0.0025) * capital;
  if (finalSize < minSize) {
    return {
      size: 0,
      tier: 'REJECTED',
      kelly: kellyBet,
      reason: `Position too small: $${finalSize.toFixed(0)} < $${minSize.toFixed(0)} minimum (${((limits.minPositionSizePct || 0.0025)*100).toFixed(2)}% of capital)`,
      adjustedProb,
      evPct,
      edge,
    };
  }

  return {
    size: finalSize,
    tier,
    kelly: kellyBet,
    reason: `${tier}: Kelly $${kellySizeValue.toFixed(0)}, Cap $${capSize.toFixed(0)} → $${finalSize.toFixed(0)}`,
    adjustedProb,
    evPct,
    edge
  };
}

/**
 * Main risk check - MUST pass before opening any trade
 * @param {Object} trade - Proposed trade
 * @param {Object} db - Database instance
 * @param {Object} config - Config with capital and limits
 * @returns {Object} { allowed: boolean, reasons: string[] }
 */
export async function canOpenTrade(trade, db, config) {
  const initialCapital = config.executor?.paperCapital || 10000;
  const capital = config.executor?.effectiveCapital || initialCapital;
  // Wire executor config percentage overrides to DEFAULT_LIMITS
  const executorOverrides = {};
  if (config.executor?.maxTotalExposurePct) {
    executorOverrides.maxExposurePct = config.executor.maxTotalExposurePct;
  }
  if (config.executor?.maxOpenPositions) {
    executorOverrides.maxPositions = config.executor.maxOpenPositions;
  }
  if (config.executor?.maxCategoryExposurePct) {
    executorOverrides.maxCategoryExposurePct = config.executor.maxCategoryExposurePct;
  }
  if (config.executor?.maxEventPositions) {
    executorOverrides.maxEventPositions = config.executor.maxEventPositions;
  }
  if (config.executor?.maxEventExposurePct) {
    executorOverrides.maxEventExposurePct = config.executor.maxEventExposurePct;
  }
  const limits = { ...DEFAULT_LIMITS, ...executorOverrides };
  const streamLimits = STREAM_LIMITS[trade.streamType] || STREAM_LIMITS.standard;

  const reasons = [];

  // Fetch all risk metrics in ONE query (optimized from 7+ queries)
  const metrics = await db.getRiskMetrics(
    trade.marketId, trade.streamType, limits.cooldownHours,
    trade.eventId || null, trade.category || null
  );

  // 1. Check total exposure (50% hard cap)
  const maxExposure = capital * limits.maxExposurePct;
  if (metrics.totalExposure + trade.cost > maxExposure) {
    reasons.push(`总敞口超限: $${(metrics.totalExposure + trade.cost).toFixed(0)} > $${maxExposure.toFixed(0)} (${(limits.maxExposurePct * 100).toFixed(0)}%)`);
  }
  
  // 2. Check strategy exposure (25% per strategy)
  const maxStrategyExposure = capital * Math.min(limits.maxStrategyPct, streamLimits.maxExposurePct);
  if (metrics.strategyExposure + trade.cost > maxStrategyExposure) {
    reasons.push(`策略敞口超限: ${trade.streamType} $${(metrics.strategyExposure + trade.cost).toFixed(0)} > $${maxStrategyExposure.toFixed(0)}`);
  }
  
  // 3. Check total position count
  if (metrics.positionCount >= limits.maxPositions) {
    reasons.push(`总持仓数超限: ${metrics.positionCount} >= ${limits.maxPositions}`);
  }
  
  // 4. Check stream position count
  if (metrics.streamPositionCount >= streamLimits.maxPositions) {
    reasons.push(`策略持仓数超限: ${trade.streamType} ${metrics.streamPositionCount} >= ${streamLimits.maxPositions}`);
  }
  
  // 5. Check for duplicate position
  if (metrics.hasPosition) {
    reasons.push(`已有该市场持仓: ${trade.marketId}`);
  }

  // 6. Check event concentration
  if (trade.eventId && metrics.eventPositionCount >= limits.maxEventPositions) {
    reasons.push(`事件集中度超限: ${metrics.eventPositionCount} >= ${limits.maxEventPositions} positions on event`);
  }
  const maxEventExposure = capital * (limits.maxEventExposurePct || 0.05);
  if (trade.eventId && metrics.eventExposure + trade.cost > maxEventExposure) {
    reasons.push(`事件敞口超限: event $${(metrics.eventExposure + trade.cost).toFixed(0)} > $${maxEventExposure.toFixed(0)} (${((limits.maxEventExposurePct || 0.05)*100).toFixed(0)}%)`);
  }

  // 7. Check category concentration
  if (trade.category) {
    const maxCategoryExposure = capital * limits.maxCategoryExposurePct;
    if (metrics.categoryExposure + trade.cost > maxCategoryExposure) {
      reasons.push(`类别敞口超限: ${trade.category} $${(metrics.categoryExposure + trade.cost).toFixed(0)} > $${maxCategoryExposure.toFixed(0)}`);
    }
  }

  // 8. Circuit breaker: daily loss limit
  if (metrics.dailyRealizedPnl < -(capital * limits.dailyLossLimitPct)) {
    reasons.push(`日亏损熔断: $${metrics.dailyRealizedPnl.toFixed(0)} < -$${(capital * limits.dailyLossLimitPct).toFixed(0)}`);
  }

  // 9. Check minimum EV (use stream-specific thresholds)
  const thresholds = STREAM_THRESHOLDS[trade.streamType] || STREAM_THRESHOLDS.standard || { minEV: limits.minEV };
  if (trade.ev !== undefined && trade.ev < thresholds.minEV) {
    reasons.push(`EV过低: ${(trade.ev * 100).toFixed(1)}% < ${(thresholds.minEV * 100).toFixed(1)}% (${trade.streamType})`);
  }

  // 10. Check minimum confidence
  if (trade.confidence !== undefined && trade.confidence < limits.minConfidence) {
    reasons.push(`置信度过低: ${(trade.confidence * 100).toFixed(0)}% < ${(limits.minConfidence * 100).toFixed(0)}%`);
  }

  // 11. Check cooldown (same market)
  if (metrics.inCooldown) {
    reasons.push(`市场冷却中: ${trade.marketId} 在 ${limits.cooldownHours}h 内有交易`);
  }

  // 12. Check tilt cooldown (consecutive losses)
  if (metrics.lossStreak >= limits.tiltLossStreak && metrics.lastTradeTime) {
    const hoursSinceLastTrade = (Date.now() - new Date(metrics.lastTradeTime).getTime()) / 3600000;
    if (hoursSinceLastTrade < limits.tiltCooldownHours) {
      reasons.push(`连亏冷却中: ${metrics.lossStreak}连败, 需等待 ${(limits.tiltCooldownHours - hoursSinceLastTrade).toFixed(1)}h`);
    }
  }
  
  // Log result
  if (reasons.length > 0) {
    console.log(`[RISK] ⛔ BLOCKED: ${reasons.join('; ')}`);
    return { allowed: false, reasons };
  }
  
  console.log(`[RISK] ✅ PASSED: ${trade.streamType} ${trade.marketId} $${trade.cost.toFixed(0)}`);
  return { allowed: true, reasons: [] };
}

/**
 * Get current risk status summary
 */
export async function getRiskStatus(db, config) {
  const capital = config.executor?.paperCapital || 10000;
  const executorOverrides = {};
  if (config.executor?.maxTotalExposurePct) {
    executorOverrides.maxExposurePct = config.executor.maxTotalExposurePct;
  }
  if (config.executor?.maxOpenPositions) {
    executorOverrides.maxPositions = config.executor.maxOpenPositions;
  }
  const limits = { ...DEFAULT_LIMITS, ...executorOverrides };

  const [exposure, positionCount, lossStreak, dailyPnl] = await Promise.all([
    db.getTotalOpenExposure(),
    db.getOpenPositionCount(),
    db.getRecentLossStreak(),
    db.getDailyRealizedPnl(),
  ]);

  return {
    capital,
    exposure,
    exposurePct: exposure / capital,
    maxExposure: capital * limits.maxExposurePct,
    positionCount,
    maxPositions: limits.maxPositions,
    lossStreak,
    inTiltCooldown: lossStreak >= limits.tiltLossStreak,
    dailyPnl,
    circuitBreakerActive: dailyPnl < -(capital * limits.dailyLossLimitPct),
  };
}

export default {
  shrinkProbability,
  calculateEV,
  kellySize,
  calculatePositionSize,
  getEffectiveCapital,
  canOpenTrade,
  getRiskStatus,
  DEFAULT_LIMITS,
  STREAM_LIMITS,
  STREAM_THRESHOLDS,
};
