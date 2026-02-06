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
  maxExposurePct: 0.80,      // 80% of capital - HARD CAP
  maxStrategyPct: 0.25,      // 25% per strategy - NO EXCEPTIONS
  maxPositions: 25,          // Total open positions
  minEV: 0.03,               // 3% minimum EV after spread
  minConfidence: 0.50,       // 50% minimum confidence
  spreadPct: 0.02,           // 2% bid-ask spread (actual cost!)
  cooldownHours: 4,          // Hours before re-entering same market
  tiltCooldownHours: 2,      // Hours after 3 consecutive losses
  tiltLossStreak: 3,         // Losses to trigger tilt cooldown
  kellyFraction: 0.25,       // Quarter-Kelly (conservative)
  shrinkageAlpha: 0.45,      // Shrinkage toward market price
};

// Stream-specific limits (all must respect 25% cap)
const STREAM_LIMITS = {
  negrisk_arb: { maxPositions: 10, maxExposurePct: 0.25, kellyFraction: 0.50 },  // Higher Kelly for arb
  black_swan: { maxPositions: 100, maxExposurePct: 0.40, kellyFraction: 0.15 },  // 40% max exposure, no position count limit
  short_low: { maxPositions: 10, maxExposurePct: 0.10, kellyFraction: 0.25 },
  multi_outcome: { maxPositions: 5, maxExposurePct: 0.15, kellyFraction: 0.25 },
  breakout: { maxPositions: 5, maxExposurePct: 0.10, kellyFraction: 0.20 },
  standard: { maxPositions: 10, maxExposurePct: 0.15, kellyFraction: 0.25 },
};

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
  const adjusted = alpha * aiProbability + (1 - alpha) * marketPrice;
  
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
export function calculatePositionSize(ourProbability, marketPrice, confidence, capital, streamType = 'standard') {
  const limits = { ...DEFAULT_LIMITS };
  const streamLimits = STREAM_LIMITS[streamType] || STREAM_LIMITS.standard;
  
  // Apply shrinkage to reduce overconfidence
  const adjustedProb = shrinkProbability(ourProbability, marketPrice);
  
  // Calculate EV
  const { evPct, edge } = calculateEV(adjustedProb, marketPrice);
  
  // Below thresholds = no trade
  if (evPct < limits.minEV) {
    return { size: 0, tier: 'REJECTED', kelly: 0, reason: `EV ${(evPct*100).toFixed(1)}% < ${(limits.minEV*100)}%` };
  }
  if (confidence < limits.minConfidence) {
    return { size: 0, tier: 'REJECTED', kelly: 0, reason: `Confidence ${(confidence*100).toFixed(0)}% < ${(limits.minConfidence*100)}%` };
  }
  if (edge < 0.05) {
    return { size: 0, tier: 'REJECTED', kelly: 0, reason: `Edge ${(edge*100).toFixed(1)}% < 5%` };
  }
  
  // Calculate Kelly size
  const kellyFraction = streamLimits.kellyFraction || limits.kellyFraction;
  const kellyBet = kellySize(adjustedProb, marketPrice, kellyFraction);
  
  // Determine tier and cap
  let tier, maxPct;
  if (evPct >= 0.15 && confidence >= 0.70) {
    tier = 'HIGH';
    maxPct = 0.02;  // 2% max
  } else if (evPct >= 0.08 && confidence >= 0.60) {
    tier = 'STANDARD';
    maxPct = 0.01;  // 1% max
  } else {
    tier = 'LOW';
    maxPct = 0.005; // 0.5% max
  }
  
  // Final size is minimum of Kelly and tier cap
  const kellySizeValue = kellyBet * capital;
  const capSize = maxPct * capital;
  const finalSize = Math.min(kellySizeValue, capSize);
  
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
  const capital = config.executor?.paperCapital || 10000;
  const limits = { ...DEFAULT_LIMITS, ...(config.executor?.limits || {}) };
  const streamLimits = STREAM_LIMITS[trade.streamType] || STREAM_LIMITS.standard;
  
  const reasons = [];
  
  // 1. Check total exposure (80% hard cap)
  const currentExposure = await db.getTotalOpenExposure();
  const maxExposure = capital * limits.maxExposurePct;
  if (currentExposure + trade.cost > maxExposure) {
    reasons.push(`总敞口超限: $${(currentExposure + trade.cost).toFixed(0)} > $${maxExposure.toFixed(0)} (${(limits.maxExposurePct * 100).toFixed(0)}%)`);
  }
  
  // 2. Check strategy exposure (25% per strategy)
  const strategyExposure = await db.getStrategyExposure(trade.streamType);
  const maxStrategyExposure = capital * Math.min(limits.maxStrategyPct, streamLimits.maxExposurePct);
  if (strategyExposure + trade.cost > maxStrategyExposure) {
    reasons.push(`策略敞口超限: ${trade.streamType} $${(strategyExposure + trade.cost).toFixed(0)} > $${maxStrategyExposure.toFixed(0)}`);
  }
  
  // 3. Check total position count
  const positionCount = await db.getOpenPositionCount();
  if (positionCount >= limits.maxPositions) {
    reasons.push(`总持仓数超限: ${positionCount} >= ${limits.maxPositions}`);
  }
  
  // 4. Check stream position count
  const streamPositionCount = await db.getStreamPositionCount(trade.streamType);
  if (streamPositionCount >= streamLimits.maxPositions) {
    reasons.push(`策略持仓数超限: ${trade.streamType} ${streamPositionCount} >= ${streamLimits.maxPositions}`);
  }
  
  // 5. Check for duplicate position
  const hasPosition = await db.hasOpenPosition(trade.marketId);
  if (hasPosition) {
    reasons.push(`已有该市场持仓: ${trade.marketId}`);
  }
  
  // 6. Check minimum EV
  if (trade.ev !== undefined && trade.ev < limits.minEV) {
    reasons.push(`EV过低: ${(trade.ev * 100).toFixed(1)}% < ${(limits.minEV * 100).toFixed(0)}%`);
  }
  
  // 7. Check minimum confidence
  if (trade.confidence !== undefined && trade.confidence < limits.minConfidence) {
    reasons.push(`置信度过低: ${(trade.confidence * 100).toFixed(0)}% < ${(limits.minConfidence * 100).toFixed(0)}%`);
  }
  
  // 8. Check cooldown (same market)
  const recentTrade = await db.getRecentClosedTrades(trade.marketId, limits.cooldownHours);
  if (recentTrade) {
    reasons.push(`市场冷却中: ${trade.marketId} 在 ${limits.cooldownHours}h 内有交易`);
  }
  
  // 9. Check tilt cooldown (consecutive losses)
  const lossStreak = await db.getRecentLossStreak();
  if (lossStreak >= limits.tiltLossStreak) {
    const lastTradeTime = await db.getLastTradeTime();
    if (lastTradeTime) {
      const hoursSinceLastTrade = (Date.now() - new Date(lastTradeTime).getTime()) / 3600000;
      if (hoursSinceLastTrade < limits.tiltCooldownHours) {
        reasons.push(`连亏冷却中: ${lossStreak}连败, 需等待 ${(limits.tiltCooldownHours - hoursSinceLastTrade).toFixed(1)}h`);
      }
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
  const limits = { ...DEFAULT_LIMITS, ...(config.executor?.limits || {}) };
  
  const [exposure, positionCount, lossStreak] = await Promise.all([
    db.getTotalOpenExposure(),
    db.getOpenPositionCount(),
    db.getRecentLossStreak(),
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
  };
}

export default {
  shrinkProbability,
  calculateEV,
  kellySize,
  calculatePositionSize,
  canOpenTrade,
  getRiskStatus,
  DEFAULT_LIMITS,
  STREAM_LIMITS,
};
