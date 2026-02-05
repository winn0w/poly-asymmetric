/**
 * Price Updater — Fetches real-time prices for open positions
 * Updates unrealized P&L for dashboard display
 */

const GAMMA_API = 'https://gamma-api.polymarket.com';

/**
 * Fetch current price for a market
 * @param {string} marketId - Polymarket market ID
 * @returns {Object|null} { yes: number, no: number }
 */
async function fetchMarketPrice(marketId) {
  try {
    const url = `${GAMMA_API}/markets?id=${marketId}`;
    const response = await fetch(url);
    if (!response.ok) return null;
    
    const data = await response.json();
    const market = data?.[0];
    if (!market) return null;
    
    // outcomePrices is a JSON string like '["0.97","0.03"]' for [YES, NO]
    let prices = market.outcomePrices;
    if (typeof prices === 'string') {
      prices = JSON.parse(prices);
    }
    
    const yesPrice = parseFloat(prices?.[0]) || 0;
    const noPrice = parseFloat(prices?.[1]) || (1 - yesPrice);
    
    return { yes: yesPrice, no: noPrice };
  } catch (err) {
    console.error(`[PriceUpdater] Error fetching ${marketId}:`, err.message);
    return null;
  }
}

/**
 * Calculate unrealized P&L for a position
 * @param {Object} trade - Trade object with side, entry_price, quantity
 * @param {Object} currentPrice - { yes, no }
 * @returns {Object} { currentPrice, unrealizedPnl, unrealizedPnlPct }
 */
function calculateUnrealizedPnl(trade, currentPrice) {
  const side = trade.side;
  const entryPrice = parseFloat(trade.entry_price);
  const quantity = parseFloat(trade.quantity) || (parseFloat(trade.cost) / entryPrice);
  
  // Get current price based on side
  let currentPriceForSide;
  if (side === 'buy_yes') {
    currentPriceForSide = currentPrice.yes;
  } else if (side === 'buy_no') {
    currentPriceForSide = currentPrice.no;
  } else {
    // For sell positions, it's more complex - skip for now
    return { currentPrice: null, unrealizedPnl: 0, unrealizedPnlPct: 0 };
  }
  
  // Unrealized P&L = (current_price - entry_price) * quantity
  const unrealizedPnl = (currentPriceForSide - entryPrice) * quantity;
  const unrealizedPnlPct = (currentPriceForSide - entryPrice) / entryPrice;
  
  return {
    currentPrice: currentPriceForSide,
    unrealizedPnl,
    unrealizedPnlPct,
  };
}

/**
 * Update all open positions with current prices
 * @param {Database} db - Database instance
 */
export async function updateOpenPositionPrices(db) {
  const openTrades = await db.getOpenTrades();
  if (openTrades.length === 0) {
    console.log('[PriceUpdater] No open positions to update');
    return;
  }
  
  console.log(`[PriceUpdater] Updating ${openTrades.length} positions...`);
  
  let updated = 0;
  let totalUnrealizedPnl = 0;
  
  for (const trade of openTrades) {
    const price = await fetchMarketPrice(trade.market_id);
    if (!price) continue;
    
    const pnl = calculateUnrealizedPnl(trade, price);
    if (pnl.currentPrice === null) continue;
    
    // Update database
    await db.updateTradePrice(trade.id, pnl.currentPrice, pnl.unrealizedPnl);
    
    updated++;
    totalUnrealizedPnl += pnl.unrealizedPnl;
    
    // Rate limit
    await sleep(100);
  }
  
  console.log(`[PriceUpdater] Updated ${updated}/${openTrades.length} | Total unrealized P&L: $${totalUnrealizedPnl.toFixed(2)}`);
  
  return { updated, totalUnrealizedPnl };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export default { updateOpenPositionPrices, fetchMarketPrice, calculateUnrealizedPnl };
