/**
 * Paper Trading Engine — Simulated trading based on Gemini signals
 *
 * Strategy: Buy undervalued contracts, sell when probability converges
 * Quality over quantity — few trades, high ROI
 */

export class PaperTrader {
  constructor(config, db) {
    this.config = config;
    this.db = db;
  }

  /**
   * Process analyzed opportunities and decide on trades
   * @param {Array} analyzedOpps - Results from GeminiAnalyzer
   * @returns {Array} Executed paper trades
   */
  async processOpportunities(analyzedOpps) {
    const tradeable = analyzedOpps.filter(o => o.tradeable);
    if (tradeable.length === 0) return [];

    const openTrades = await this.db.getOpenTrades();
    const currentExposure = openTrades.reduce((sum, t) => sum + Number(t.cost), 0);
    const openMarketIds = new Set(openTrades.map(t => t.market_id));

    const newTrades = [];

    for (const opp of tradeable) {
      if (openMarketIds.has(opp.candidate.marketId)) continue;
      if (openTrades.length + newTrades.length >= this.config.maxPositionsOpen) break;
      const capital = this.config.paperCapital || 10000;
      const maxExposure = capital * (this.config.maxTotalExposurePct || 0.50);
      if (currentExposure >= maxExposure) break;

      const positionSize = this._calculatePositionSize(opp);
      if (positionSize <= 0) continue;

      const side = opp.analysis.recommendation;
      const entryPrice = side === 'buy_yes'
        ? (opp.candidate.currentOdds?.yes ?? opp.candidate.currentOdds?.[Object.keys(opp.candidate.currentOdds)[0]] ?? 0)
        : (opp.candidate.currentOdds?.no ?? opp.candidate.currentOdds?.[Object.keys(opp.candidate.currentOdds)[1]] ?? 0);

      if (entryPrice <= 0 || entryPrice >= 1) continue;

      const quantity = positionSize / entryPrice;

      const tradeId = await this.db.openTrade({
        opportunityId: opp.dbOpportunityId || null,
        marketId: opp.candidate.marketId,
        eventTitle: opp.candidate.eventTitle,
        marketQuestion: opp.candidate.marketQuestion,
        side,
        entryPrice,
        quantity,
        cost: positionSize,
        geminiEdge: opp.analysis.edge,
        geminiConfidence: opp.analysis.confidence,
      });

      newTrades.push({
        id: tradeId,
        marketId: opp.candidate.marketId,
        side,
        entryPrice,
        quantity,
        cost: positionSize,
        edge: opp.analysis.edge,
      });

      console.log(`[Trader] 📈 Opened: ${side} ${opp.candidate.marketQuestion.slice(0, 50)} @ ${(entryPrice * 100).toFixed(2)}¢, $${positionSize.toFixed(2)}, edge: ${(opp.analysis.edge * 100).toFixed(1)}%`);
    }

    return newTrades;
  }

  /**
   * Check open trades for exit conditions
   */
  async checkExits(currentPrices) {
    const openTrades = await this.db.getOpenTrades();
    const exits = [];

    for (const trade of openTrades) {
      const prices = currentPrices[trade.market_id];
      if (!prices) continue;

      const currentPrice = trade.side === 'buy_yes' ? prices.yes : prices.no;
      const entryPrice = Number(trade.entry_price);
      const quantity = Number(trade.quantity);
      const cost = Number(trade.cost);

      let exitReason = null;
      if (currentPrice >= entryPrice * this.config.takeProfitMultiple) {
        exitReason = 'take_profit';
      } else if (currentPrice <= entryPrice * (1 - this.config.stopLossPercent)) {
        exitReason = 'stop_loss';
      } else if (trade.opened_at) {
        const holdingDays = (Date.now() - new Date(trade.opened_at).getTime()) / 86400000;
        if (holdingDays >= this.config.maxHoldingDays) {
          exitReason = 'time_limit';
        }
      }

      if (exitReason) {
        const revenue = currentPrice * quantity;
        const pnl = revenue - cost;
        const exit = await this.db.closeTrade(trade.id, {
          exitPrice: currentPrice,
          revenue,
          reason: exitReason,
          pnl,
          roi: pnl / cost,
        });
        exits.push(exit);
        const emoji = pnl >= 0 ? '✅' : '❌';
        console.log(`[Trader] ${emoji} ${exitReason}: ${trade.market_question?.slice(0, 40)} | PnL: $${pnl.toFixed(2)} (${((pnl / cost) * 100).toFixed(0)}%)`);
      }
    }

    return exits;
  }

  /**
   * Tiered position sizing based on edge and confidence
   */
  _calculatePositionSize(opp) {
    const absEdge = opp.analysis.absEdge;
    const confidence = opp.analysis.confidence;
    const maxPerMarket = this.config.maxPositionPerMarket;

    let sizePercent;
    if (absEdge >= 0.30 && confidence >= 0.8) sizePercent = 1.0;
    else if (absEdge >= 0.20 && confidence >= 0.7) sizePercent = 0.70;
    else if (absEdge >= 0.15 && confidence >= 0.6) sizePercent = 0.50;
    else if (absEdge >= 0.10 && confidence >= 0.5) sizePercent = 0.30;
    else return 0;

    return maxPerMarket * sizePercent;
  }
}
