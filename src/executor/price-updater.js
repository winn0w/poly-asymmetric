/**
 * Price Updater — Fetches real-time prices for open positions
 * Updates unrealized P&L for dashboard display
 */

import { PolymarketAPI } from '../scanner/polymarket-api.js';

const api = new PolymarketAPI();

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
 * @param {Object} priceMap - Optional pre-fetched prices keyed by marketId { marketId: { yes, no } }
 */
export async function updateOpenPositionPrices(db, priceMap = {}) {
  const openTrades = await db.getOpenTrades();
  if (openTrades.length === 0) {
    console.log('[PriceUpdater] No open positions to update');
    return;
  }

  console.log(`[PriceUpdater] Updating ${openTrades.length} positions...`);

  // Identify markets that need fetching (not in priceMap)
  const needFetch = new Set();
  for (const trade of openTrades) {
    if (!priceMap[trade.market_id]) {
      needFetch.add(trade.market_id);
    }
  }

  // Fetch missing prices via PolymarketAPI (with built-in retry/rate-limit)
  const fetchErrors = [];
  for (const marketId of needFetch) {
    try {
      const market = await api.getMarket(marketId);
      if (market) {
        let prices = market.outcomePrices;
        if (typeof prices === 'string') {
          prices = JSON.parse(prices);
        }
        const yesPrice = parseFloat(prices?.[0]) || 0;
        const noPrice = parseFloat(prices?.[1]) || (1 - yesPrice);
        priceMap[marketId] = { yes: yesPrice, no: noPrice };
      }
    } catch (err) {
      fetchErrors.push(marketId);
    }
    await sleep(100);
  }
  if (fetchErrors.length > 0) {
    console.warn(`[PriceUpdater] Failed to fetch ${fetchErrors.length} markets`);
  }

  // Calculate PnL and collect batch updates
  const updates = [];
  let totalUnrealizedPnl = 0;

  for (const trade of openTrades) {
    const price = priceMap[trade.market_id];
    if (!price) continue;

    const pnl = calculateUnrealizedPnl(trade, price);
    if (pnl.currentPrice === null) continue;

    updates.push({
      tradeId: trade.id,
      currentPrice: pnl.currentPrice,
      unrealizedPnl: pnl.unrealizedPnl,
    });
    totalUnrealizedPnl += pnl.unrealizedPnl;
  }

  // Batch update all trades in one query
  if (updates.length > 0) {
    await db.batchUpdateTradePrices(updates);
  }

  console.log(`[PriceUpdater] Updated ${updates.length}/${openTrades.length} | Total unrealized P&L: $${totalUnrealizedPnl.toFixed(2)}`);

  return { updated: updates.length, totalUnrealizedPnl };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export default { updateOpenPositionPrices, calculateUnrealizedPnl };
