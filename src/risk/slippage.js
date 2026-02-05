/**
 * Slippage Calculator
 * 
 * Calculates effective execution price based on orderbook depth.
 * Essential for determining if a trade is actually profitable after market impact.
 */

/**
 * Calculate effective price when executing against orderbook
 * @param {Array} levels - Orderbook levels [{price, size}] sorted best-to-worst
 * @param {number} sizeUsd - Size to execute in USD
 * @returns {Object|null} {avgPrice, slippage, filled, unfilled}
 */
export function calculateEffectivePrice(levels, sizeUsd) {
  if (!levels || levels.length === 0 || sizeUsd <= 0) {
    return null;
  }

  let remainingUsd = sizeUsd;
  let totalShares = 0;
  let totalCost = 0;

  for (const level of levels) {
    const levelPrice = Number(level.price);
    const levelSize = Number(level.size);
    
    if (levelPrice <= 0 || levelSize <= 0) continue;

    // How much USD can we fill at this level?
    const levelValueUsd = levelSize * levelPrice;
    const fillUsd = Math.min(remainingUsd, levelValueUsd);
    const fillShares = fillUsd / levelPrice;

    totalCost += fillUsd;
    totalShares += fillShares;
    remainingUsd -= fillUsd;

    if (remainingUsd <= 0.01) break;  // Close enough
  }

  if (totalShares === 0) return null;

  const avgPrice = totalCost / totalShares;
  const bestPrice = Number(levels[0].price);
  const slippage = Math.abs(avgPrice - bestPrice) / bestPrice;

  return {
    avgPrice,
    bestPrice,
    slippage,
    filled: totalCost,
    unfilled: Math.max(0, remainingUsd),
    shares: totalShares,
  };
}

/**
 * Estimate slippage for a market without full orderbook data
 * Uses heuristic based on liquidity
 */
export function estimateSlippage(liquidity, sizeUsd) {
  if (!liquidity || liquidity <= 0) return 1;  // Max slippage (can't trade)
  
  // Heuristic: slippage ≈ (size / liquidity)^0.5 * 0.1
  // $100 order on $20k liquidity = 0.7% slippage
  // $100 order on $5k liquidity = 1.4% slippage
  const ratio = sizeUsd / liquidity;
  const slippage = Math.sqrt(ratio) * 0.1;
  
  return Math.min(slippage, 0.5);  // Cap at 50%
}

/**
 * Check if slippage is acceptable for trading
 */
export function isSlippageAcceptable(slippage, maxSlippage = 0.05) {
  return slippage < maxSlippage;
}

/**
 * Get position adjustment factor based on slippage
 */
export function getSlippageAdjustment(slippage) {
  if (slippage >= 0.1) return 0;       // Don't trade (10%+ slippage)
  if (slippage >= 0.05) return 0.5;    // Half position
  if (slippage >= 0.03) return 0.75;   // 75% position
  return 1.0;                          // Full position
}

/**
 * Calculate net profit after slippage
 * @param {number} grossEdge - Expected edge before slippage
 * @param {number} slippage - Estimated slippage
 * @returns {number} Net edge after slippage
 */
export function calculateNetEdge(grossEdge, slippage) {
  // Entry slippage + exit slippage
  const totalSlippage = slippage * 2;
  return Math.max(0, grossEdge - totalSlippage);
}
