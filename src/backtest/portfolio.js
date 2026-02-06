/**
 * Portfolio — In-memory portfolio for backtesting.
 * Provides getRiskMetrics() with same shape as db.getRiskMetrics()
 * so canOpenTrade() works unmodified.
 */

export class Portfolio {
  constructor(initialCapital = 10000) {
    this.initialCapital = initialCapital;
    this.cash = initialCapital;
    this.positions = [];
    this.closedTrades = [];
    this.nextId = 1;
  }

  get capital() {
    return this.initialCapital;
  }

  getRiskMetrics(marketId, streamType, cooldownHours = 4, eventId = null, category = null) {
    const open = this.positions;
    const totalExposure = open.reduce((s, t) => s + Number(t.cost), 0);
    const strategyExposure = open.filter(t => t.streamType === streamType).reduce((s, t) => s + Number(t.cost), 0);
    const positionCount = open.length;
    const streamPositionCount = open.filter(t => t.streamType === streamType).length;
    const hasPosition = open.some(t => t.marketId === marketId);

    const cooldownMs = cooldownHours * 3600000;
    const now = Date.now();
    const inCooldown = this.closedTrades.some(t =>
      t.marketId === marketId && t.closedAt && (now - new Date(t.closedAt).getTime()) < cooldownMs
    );

    const recentClosed = [...this.closedTrades].sort((a, b) =>
      (new Date(b.closedAt || 0).getTime()) - (new Date(a.closedAt || 0).getTime())
    );
    let lossStreak = 0;
    for (const t of recentClosed.slice(0, 5)) {
      if ((t.pnl || 0) < 0) lossStreak++;
      else break;
    }

    const lastTradeTime = recentClosed[0]?.closedAt || null;
    const eventPositionCount = eventId ? open.filter(t => t.eventId === eventId).length : 0;
    const eventExposure = eventId ? open.filter(t => t.eventId === eventId).reduce((s, t) => s + Number(t.cost), 0) : 0;
    const categoryExposure = category ? open.filter(t => t.category === category).reduce((s, t) => s + Number(t.cost), 0) : 0;

    const oneDayAgo = now - 86400000;
    const dailyRealizedPnl = this.closedTrades
      .filter(t => t.closedAt && new Date(t.closedAt).getTime() > oneDayAgo)
      .reduce((s, t) => s + (t.pnl || 0), 0);

    return {
      totalExposure, strategyExposure, positionCount, streamPositionCount,
      hasPosition, inCooldown, lastTradeTime, lossStreak,
      eventPositionCount, eventExposure, categoryExposure, dailyRealizedPnl,
    };
  }

  openTrade(trade) {
    const id = this.nextId++;
    const position = { id, ...trade, openedAt: trade.openedAt || new Date(), status: 'open' };
    this.positions.push(position);
    this.cash -= Number(trade.cost);
    return id;
  }

  closeTrade(tradeId, exit) {
    const idx = this.positions.findIndex(t => t.id === tradeId);
    if (idx === -1) return null;
    const trade = this.positions.splice(idx, 1)[0];
    const closed = {
      ...trade,
      exitPrice: exit.exitPrice, revenue: exit.revenue,
      reason: exit.reason, pnl: exit.pnl, roi: exit.roi,
      closedAt: exit.closedAt || new Date(), status: 'closed',
    };
    this.closedTrades.push(closed);
    this.cash += exit.revenue || 0;
    return closed;
  }

  getOpenTrades() { return this.positions; }

  getEquity(priceMap = {}) {
    let mtm = 0;
    for (const pos of this.positions) {
      const px = priceMap[pos.marketId];
      if (!px) { mtm += Number(pos.cost); continue; }
      const qty = Number(pos.quantity);
      if (pos.side === 'buy_yes') mtm += px.yes * qty;
      else if (pos.side === 'buy_no') mtm += px.no * qty;
      else mtm += Number(pos.cost);
    }
    return this.cash + mtm;
  }
}
