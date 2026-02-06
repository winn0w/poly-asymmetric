/**
 * BacktestResults — Computes and formats backtest performance metrics.
 */

export class BacktestResults {
  constructor(closedTrades, equityCurve = []) {
    this.trades = closedTrades;
    this.equityCurve = equityCurve;
    this._compute();
  }

  _compute() {
    const trades = this.trades;
    if (trades.length === 0) {
      this.totalPnl = 0; this.winRate = 0; this.avgWin = 0; this.avgLoss = 0;
      this.profitFactor = 0; this.maxDrawdown = 0; this.maxDrawdownPct = 0;
      this.sharpe = 0; this.tradeCount = 0; this.byStrategy = {};
      return;
    }
    this.tradeCount = trades.length;
    this.totalPnl = trades.reduce((s, t) => s + (t.pnl || 0), 0);
    const wins = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);
    this.winRate = wins.length / trades.length;
    this.avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.pnl, 0) / wins.length : 0;
    this.avgLoss = losses.length > 0 ? losses.reduce((s, t) => s + t.pnl, 0) / losses.length : 0;
    const totalWins = wins.reduce((s, t) => s + t.pnl, 0);
    const totalLosses = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
    this.profitFactor = totalLosses > 0 ? totalWins / totalLosses : (totalWins > 0 ? Infinity : 0);
    this._computeDrawdown();
    this._computeSharpe();
    this._computeByStrategy();
  }

  _computeDrawdown() {
    if (this.equityCurve.length < 2) { this.maxDrawdown = 0; this.maxDrawdownPct = 0; return; }
    let peak = this.equityCurve[0], maxDD = 0, maxDDPct = 0;
    for (const eq of this.equityCurve) {
      if (eq > peak) peak = eq;
      const dd = peak - eq;
      const ddPct = peak > 0 ? dd / peak : 0;
      if (dd > maxDD) maxDD = dd;
      if (ddPct > maxDDPct) maxDDPct = ddPct;
    }
    this.maxDrawdown = maxDD;
    this.maxDrawdownPct = maxDDPct;
  }

  _computeSharpe() {
    if (this.trades.length < 2) { this.sharpe = 0; return; }
    const returns = this.trades.map(t => (t.pnl || 0) / (Number(t.cost) || 1));
    const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
    const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / returns.length;
    const stddev = Math.sqrt(variance);
    this.sharpe = stddev > 0 ? (mean / stddev) * Math.sqrt(250) : 0;
  }

  _computeByStrategy() {
    this.byStrategy = {};
    for (const t of this.trades) {
      const st = t.streamType || t.strategy_type || 'unknown';
      if (!this.byStrategy[st]) this.byStrategy[st] = { count: 0, pnl: 0, wins: 0 };
      this.byStrategy[st].count++;
      this.byStrategy[st].pnl += t.pnl || 0;
      if (t.pnl > 0) this.byStrategy[st].wins++;
    }
    for (const st of Object.keys(this.byStrategy)) {
      this.byStrategy[st].winRate = this.byStrategy[st].count > 0
        ? this.byStrategy[st].wins / this.byStrategy[st].count : 0;
    }
  }

  format() {
    if (this.tradeCount === 0) return '=== Backtest Results ===\nNo trades executed.';
    const lines = [
      '=== Backtest Results ===',
      `Trades: ${this.tradeCount} | Win Rate: ${(this.winRate * 100).toFixed(1)}%`,
      `Total P&L: $${this.totalPnl.toFixed(2)}`,
      `Avg Win: $${this.avgWin.toFixed(2)} | Avg Loss: $${this.avgLoss.toFixed(2)}`,
      `Profit Factor: ${this.profitFactor === Infinity ? '\u221E' : this.profitFactor.toFixed(2)}`,
      `Max Drawdown: $${this.maxDrawdown.toFixed(2)} (${(this.maxDrawdownPct * 100).toFixed(1)}%)`,
      `Sharpe Ratio: ${this.sharpe.toFixed(2)}`,
    ];
    const stratEntries = Object.entries(this.byStrategy);
    if (stratEntries.length > 0) {
      lines.push('\nBy Strategy:');
      for (const [st, s] of stratEntries) {
        lines.push(`  ${st}: ${s.count} trades, P&L $${s.pnl.toFixed(2)}, WR ${(s.winRate * 100).toFixed(0)}%`);
      }
    }
    return lines.join('\n');
  }
}
