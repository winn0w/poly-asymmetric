/**
 * BacktestEngine — Replays market snapshots through existing risk/trade logic.
 */

import { Portfolio } from './portfolio.js';
import { BacktestResults } from './results.js';
import { calculatePositionSize, canOpenTrade } from '../risk/position-control.js';
import { checkExit } from '../risk/exit-manager.js';

export class BacktestEngine {
  constructor(config = {}) {
    this.config = { initialCapital: 10000, ...config };
    this.snapshots = [];
    this.signals = [];
  }

  async loadSnapshots(db, startDate, endDate) {
    const { rows } = await db.pool.query(
      `SELECT market_id, yes_price, no_price, snapshot_at
       FROM market_snapshots WHERE snapshot_at BETWEEN $1 AND $2
       ORDER BY snapshot_at ASC`,
      [startDate, endDate]
    );
    const grouped = {};
    for (const row of rows) {
      const key = new Date(row.snapshot_at).toISOString().slice(0, 16);
      if (!grouped[key]) grouped[key] = { timestamp: new Date(row.snapshot_at), markets: {} };
      grouped[key].markets[row.market_id] = { yes: Number(row.yes_price), no: Number(row.no_price) };
    }
    this.snapshots = Object.values(grouped).sort((a, b) => a.timestamp - b.timestamp);
    return this.snapshots.length;
  }

  loadSyntheticSnapshots(data) {
    this.snapshots = data.map(d => ({
      timestamp: d.timestamp instanceof Date ? d.timestamp : new Date(d.timestamp),
      markets: d.markets,
    }));
    return this.snapshots.length;
  }

  addSignal(timestamp, signal) {
    this.signals.push({
      timestamp: timestamp instanceof Date ? timestamp : new Date(timestamp),
      signal,
    });
  }

  async run() {
    const portfolio = new Portfolio(this.config.initialCapital);
    const equityCurve = [this.config.initialCapital];
    const sortedSignals = [...this.signals].sort((a, b) => a.timestamp - b.timestamp);
    let signalIdx = 0;

    for (const snapshot of this.snapshots) {
      const priceMap = snapshot.markets;

      // Check exits
      for (const trade of [...portfolio.getOpenTrades()]) {
        const px = priceMap[trade.marketId];
        if (!px) continue;
        const exitCheck = checkExit(
          { ...trade, entry_price: trade.entryPrice, cost: trade.cost, quantity: trade.quantity,
            strategy_type: trade.streamType, opened_at: trade.openedAt },
          px.yes, null
        );
        if (exitCheck.shouldExit) {
          let exitPrice, exitValue;
          if (trade.side === 'buy_yes') { exitPrice = px.yes; exitValue = px.yes * Number(trade.quantity); }
          else { exitPrice = 1 - px.yes; exitValue = (1 - px.yes) * Number(trade.quantity); }
          portfolio.closeTrade(trade.id, {
            exitPrice, revenue: exitValue, reason: exitCheck.reason,
            pnl: exitValue - Number(trade.cost),
            roi: Number(trade.cost) > 0 ? (exitValue - Number(trade.cost)) / Number(trade.cost) : 0,
            closedAt: snapshot.timestamp,
          });
        }
      }

      // Process signals
      while (signalIdx < sortedSignals.length && sortedSignals[signalIdx].timestamp <= snapshot.timestamp) {
        const { signal } = sortedSignals[signalIdx++];
        const px = priceMap[signal.marketId];
        if (!px) continue;
        const entryPrice = signal.side === 'buy_yes' ? px.yes : px.no;
        if (entryPrice <= 0 || entryPrice >= 1) continue;

        const sizing = calculatePositionSize(
          signal.ourProbability || 0.5, entryPrice,
          signal.confidence || 0.5, portfolio.capital,
          signal.streamType || 'standard', signal.side || 'buy_yes'
        );
        if (sizing.size === 0) continue;

        const cost = Math.min(sizing.size, signal.cost || sizing.size);
        const quantity = cost / entryPrice;

        const mockDb = {
          getRiskMetrics: (mId, st, cd, eId, cat) =>
            Promise.resolve(portfolio.getRiskMetrics(mId, st, cd, eId, cat)),
        };
        const check = await canOpenTrade({
          marketId: signal.marketId, eventId: signal.eventId, category: signal.category,
          streamType: signal.streamType || 'standard', side: signal.side || 'buy_yes',
          cost, entryPrice, quantity,
          confidence: signal.confidence || 0.5, ourProbability: signal.ourProbability || 0.5,
        }, mockDb, { executor: { paperCapital: portfolio.capital } });

        if (!check.allowed) continue;

        portfolio.openTrade({
          marketId: signal.marketId, eventId: signal.eventId, category: signal.category,
          side: signal.side || 'buy_yes', entryPrice, quantity, cost,
          streamType: signal.streamType || 'standard',
          confidence: signal.confidence || 0.5, ourProbability: signal.ourProbability || 0.5,
          openedAt: snapshot.timestamp,
        });
      }

      equityCurve.push(portfolio.getEquity(priceMap));
    }

    return new BacktestResults(portfolio.closedTrades, equityCurve);
  }
}
