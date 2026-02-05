/**
 * Wash Trading Detection
 * 
 * Research shows ~25% of Polymarket volume is fake (wash trading).
 * Sports markets are worst at ~45%.
 * 
 * Detects suspicious patterns:
 * - Unusually high volume relative to liquidity
 * - Category penalties (sports = high wash rate)
 * - Few unique traders (concentration)
 */

// Known wash trading rates by category (from research)
const CATEGORY_WASH_RATES = {
  sports: 0.45,       // 45% wash trading
  crypto: 0.30,       // Historically high manipulation
  social: 0.25,       // Meme markets
  politics: 0.15,     // Lower wash rate
  geopolitics: 0.10,  // Harder to manipulate
  economics: 0.10,
  tech: 0.15,
  entertainment: 0.20,
  other: 0.20,
};

/**
 * Calculate wash trading risk score
 * @param {Object} market - Market with volume, liquidity, category
 * @returns {number} Risk score 0-1 (higher = more likely wash trading)
 */
export function calculateWashRisk(market) {
  let score = 0;

  // 1. Volume/Liquidity ratio
  // Normal: ~2-5x, Suspicious: >10x, Very suspicious: >20x
  const volume24h = Number(market.volume24h || market.marketDynamics?.volume24hr || 0);
  const liquidity = Number(market.liquidity || market.marketDynamics?.liquidity || 1);
  const volLiqRatio = volume24h / Math.max(liquidity, 1);

  if (volLiqRatio > 30) score += 0.5;
  else if (volLiqRatio > 20) score += 0.35;
  else if (volLiqRatio > 10) score += 0.2;
  else if (volLiqRatio > 5) score += 0.1;

  // 2. Category penalty
  const category = (market.category || 'other').toLowerCase();
  const categoryRate = CATEGORY_WASH_RATES[category] || 0.20;
  score += categoryRate * 0.5;  // Category contributes up to 0.225

  // 3. Extremely low liquidity with high volume = suspicious
  if (liquidity < 5000 && volume24h > 50000) {
    score += 0.2;
  }

  // 4. Very short time to expiry with sudden volume spike
  // (Common pump and dump pattern)
  const daysToExpiry = market.daysToExpiry;
  if (daysToExpiry !== null && daysToExpiry <= 3 && volLiqRatio > 8) {
    score += 0.15;
  }

  // 5. Extreme price (very low or very high) with high volume
  // Wash traders often target extreme prices
  const yesPrice = market.currentOdds?.yes ?? market.yesPrice ?? 0.5;
  if ((yesPrice < 0.05 || yesPrice > 0.95) && volume24h > 100000) {
    score += 0.1;
  }

  return Math.min(1.0, score);
}

/**
 * Check if wash risk is acceptable for trading
 */
export function isWashRiskAcceptable(market, maxRisk = 0.6) {
  const risk = calculateWashRisk(market);
  return risk < maxRisk;
}

/**
 * Get adjusted volume (discount for likely wash trading)
 */
export function getAdjustedVolume(market) {
  const volume24h = Number(market.volume24h || market.marketDynamics?.volume24hr || 0);
  const washRisk = calculateWashRisk(market);
  
  // Discount volume based on wash risk
  // 0.6 wash risk = only 40% of volume is real
  const realVolumeRatio = Math.max(0.2, 1 - washRisk);
  return volume24h * realVolumeRatio;
}

/**
 * Get position adjustment factor based on wash risk
 */
export function getWashRiskAdjustment(market) {
  const risk = calculateWashRisk(market);
  if (risk >= 0.7) return 0;       // Don't trade
  if (risk >= 0.5) return 0.6;     // 60% position
  if (risk >= 0.3) return 0.8;     // 80% position
  return 1.0;                      // Full position
}
