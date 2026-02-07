/**
 * Exit Manager - 退出策略管理
 * 
 * 四种退出触发条件：
 * 1. 止盈 (Take Profit) - 达到目标利润比例
 * 2. 止损 (Stop Loss) - 亏损超过阈值
 * 3. 时间退出 (Time Exit) - 持仓超时或接近解决
 * 4. Edge 消失 (Edge Erosion) - 边缘优势低于阈值
 */

// 退出配置（基于研究报告）
export const EXIT_CONFIG = {
  // === 止盈配置 (% of max possible profit) ===
  takeProfit: {
    negrisk_arb: 0.50,      // NegRisk 套利：50%
    black_swan: 0.30,       // 黑天鹅：30%（高波动，早锁利）
    multi_outcome: 0.50,    // 多结果：50%
    short_low: 0.70,        // 做空低价：70%
    breakout: 0.50,         // 突破：50%
    default: 0.50
  },

  // === 成本基准止盈 (% of cost basis) - 备选触发条件 ===
  // 对于便宜合约，maxProfit 很大，所以需要成本基准的止盈
  takeProfitCostBasis: {
    negrisk_arb: 0.30,      // 套利：30%
    black_swan: 0.50,       // 黑天鹅：50%（成本翻半即止盈）
    multi_outcome: 0.50,    // 多结果：50%
    short_low: 1.00,        // 做空低价：100%（翻倍）
    breakout: 0.50,         // 突破：50%
    default: 0.50
  },

  // === 止损配置 (% of position value) ===
  stopLoss: {
    negrisk_arb: 0.025,     // 套利：2.5%（低风险策略严格止损）
    black_swan: 0.25,       // 黑天鹅：25%
    multi_outcome: 0.15,    // 多结果：15%
    short_low: 0.20,        // 做空低价：20%
    breakout: 0.12,         // 突破：12%
    default: 0.15
  },

  // === 时间退出配置 ===
  time: {
    maxHoldHours: 336,              // 最长持仓 14 天
    resolutionBufferHours: 48,      // 解决前 48 小时退出
    sportsExitBeforeStartHours: 2,  // 体育赛事开始前 2 小时
    maxHoldByStrategy: {
      negrisk_arb: 72,              // 套利最多 72 小时 (arb is risk-free)
      breakout: 24,                 // 突破最多 24 小时 (news needs time)
      black_swan: 336,              // 黑天鹅 14 天 (long-tail events)
      short_low: 168,               // 做空低价 7 天 (theta decay)
      multi_outcome: 168,           // 多结果 7 天
    }
  },

  // === Edge 消失阈值 ===
  minEdge: {
    negrisk_arb: 0.005,     // 套利：0.5%
    black_swan: 0.10,       // 黑天鹅：10%
    multi_outcome: 0.03,    // 多结果：3%
    short_low: 0.03,        // 做空低价：3%
    breakout: 0.05,         // 突破：5%
    default: 0.03
  },

  // === 熔断机制 ===
  circuitBreakers: {
    dailyLossLimitPct: 0.05,    // 日亏损 5% 停止交易
    leverageTrigger: 1.0,       // 杠杆 100% 触发
    positionCountTrigger: 28,   // 持仓数 28 触发警告
  }
};

/**
 * 检查是否应该退出持仓
 * @param {Object} trade - 交易对象
 * @param {number} currentPrice - 当前市场价格
 * @param {number} ourProbability - 我们估计的概率（可选，用于 edge 检查）
 * @returns {Object} { shouldExit, reason, urgency }
 */
export function checkExit(trade, currentPrice, ourProbability = null) {
  const strategy = trade.strategy_type || 'default';
  const entryPrice = Number(trade.entry_price);
  const cost = Number(trade.cost);
  const side = trade.side; // 'buy_yes', 'buy_no'
  
  // 计算当前盈亏
  const { unrealizedPnl, unrealizedPnlPct, maxProfit, profitCaptured } = 
    calculatePnL(trade, currentPrice);

  const result = {
    shouldExit: false,
    reason: null,
    urgency: 'low', // low, medium, high, critical
    details: {
      unrealizedPnl,
      unrealizedPnlPct,
      profitCaptured,
      currentPrice,
      entryPrice
    }
  };

  // 1a. 止盈检查（基于最大利润比例）
  const takeProfitThreshold = EXIT_CONFIG.takeProfit[strategy] || EXIT_CONFIG.takeProfit.default;
  if (profitCaptured >= takeProfitThreshold) {
    result.shouldExit = true;
    result.reason = `TAKE_PROFIT: ${(profitCaptured * 100).toFixed(1)}% of max profit captured (threshold: ${(takeProfitThreshold * 100).toFixed(0)}%)`;
    result.urgency = 'medium';
    return result;
  }

  // 1b. 止盈检查（基于成本比例）- 对便宜合约更合理
  const costBasisThreshold = EXIT_CONFIG.takeProfitCostBasis?.[strategy] || EXIT_CONFIG.takeProfitCostBasis?.default || 0.50;
  if (unrealizedPnlPct >= costBasisThreshold) {
    result.shouldExit = true;
    result.reason = `TAKE_PROFIT_COST: ${(unrealizedPnlPct * 100).toFixed(1)}% gain on cost (threshold: ${(costBasisThreshold * 100).toFixed(0)}%)`;
    result.urgency = 'medium';
    return result;
  }

  // 2. 止损检查
  const stopLossThreshold = EXIT_CONFIG.stopLoss[strategy] || EXIT_CONFIG.stopLoss.default;
  if (unrealizedPnlPct <= -stopLossThreshold) {
    result.shouldExit = true;
    result.reason = `STOP_LOSS: ${(unrealizedPnlPct * 100).toFixed(1)}% loss (threshold: -${(stopLossThreshold * 100).toFixed(0)}%)`;
    result.urgency = 'high';
    return result;
  }

  // 3. 时间退出检查
  const timeCheck = checkTimeExit(trade);
  if (timeCheck.shouldExit) {
    result.shouldExit = true;
    result.reason = timeCheck.reason;
    result.urgency = timeCheck.urgency;
    return result;
  }

  // 4. Edge 消失检查（需要当前概率估计）
  if (ourProbability !== null) {
    const edgeCheck = checkEdgeErosion(trade, currentPrice, ourProbability);
    if (edgeCheck.shouldExit) {
      result.shouldExit = true;
      result.reason = edgeCheck.reason;
      result.urgency = edgeCheck.urgency;
      return result;
    }
  }

  return result;
}

/**
 * 计算盈亏
 */
function calculatePnL(trade, currentPrice) {
  const entryPrice = Number(trade.entry_price);
  const quantity = Number(trade.quantity);
  const cost = Number(trade.cost);
  const side = trade.side;

  // 二元期权: 赢得 $1，输得 $0
  // buy_yes: 如果结果是 YES，得到 $1 × quantity
  // buy_no: 如果结果是 NO，得到 $1 × quantity

  let currentValue;
  let maxProfit;
  
  if (side === 'buy_yes') {
    // 当前价值 = 当前YES价格 × 数量
    currentValue = currentPrice * quantity;
    // 最大利润 = (1 - 入场价) × 数量
    maxProfit = (1 - entryPrice) * quantity;
  } else if (side === 'buy_no') {
    // 当前价值 = 当前NO价格 × 数量 = (1 - YES价格) × 数量
    currentValue = (1 - currentPrice) * quantity;
    // 最大利润 = (1 - 入场价) × 数量（入场价是NO的价格）
    maxProfit = (1 - entryPrice) * quantity;
  } else {
    // 默认
    currentValue = currentPrice * quantity;
    maxProfit = (1 - entryPrice) * quantity;
  }

  const unrealizedPnl = currentValue - cost;
  const unrealizedPnlPct = cost > 0 ? unrealizedPnl / cost : 0;
  
  // 已捕获利润比例 (0-1)
  const profitCaptured = maxProfit > 0 ? Math.max(0, unrealizedPnl / maxProfit) : 0;

  return {
    unrealizedPnl,
    unrealizedPnlPct,
    maxProfit,
    profitCaptured,
    currentValue
  };
}

/**
 * 时间退出检查
 */
function checkTimeExit(trade) {
  const strategy = trade.strategy_type || 'default';
  const openedAt = new Date(trade.opened_at);
  const now = new Date();
  const hoursHeld = (now - openedAt) / (1000 * 60 * 60);

  // 策略特定的最大持仓时间
  const maxHold = EXIT_CONFIG.time.maxHoldByStrategy[strategy] || EXIT_CONFIG.time.maxHoldHours;
  
  if (hoursHeld >= maxHold) {
    return {
      shouldExit: true,
      reason: `TIME_EXIT: Held for ${hoursHeld.toFixed(0)}h (max: ${maxHold}h)`,
      urgency: 'medium'
    };
  }

  // 解决时间检查（需要 trade.resolution_time）
  if (trade.resolution_time) {
    const resolutionTime = new Date(trade.resolution_time);
    const hoursToResolution = (resolutionTime - now) / (1000 * 60 * 60);
    
    if (hoursToResolution <= EXIT_CONFIG.time.resolutionBufferHours) {
      return {
        shouldExit: true,
        reason: `RESOLUTION_EXIT: Only ${hoursToResolution.toFixed(0)}h until resolution (buffer: ${EXIT_CONFIG.time.resolutionBufferHours}h)`,
        urgency: 'high'
      };
    }
  }

  return { shouldExit: false };
}

/**
 * Edge 消失检查
 */
function checkEdgeErosion(trade, currentPrice, ourProbability) {
  const strategy = trade.strategy_type || 'default';
  const side = trade.side;
  const minEdge = EXIT_CONFIG.minEdge[strategy] || EXIT_CONFIG.minEdge.default;

  // 计算当前 edge
  let currentEdge;
  if (side === 'buy_yes') {
    currentEdge = ourProbability - currentPrice;
  } else if (side === 'buy_no') {
    currentEdge = (1 - ourProbability) - (1 - currentPrice);
  } else {
    currentEdge = ourProbability - currentPrice;
  }

  if (currentEdge < minEdge) {
    return {
      shouldExit: true,
      reason: `EDGE_EROSION: Current edge ${(currentEdge * 100).toFixed(1)}% < min ${(minEdge * 100).toFixed(0)}%`,
      urgency: 'low'
    };
  }

  return { shouldExit: false };
}

/**
 * 批量检查所有持仓的退出条件
 * @param {Array} openTrades - 所有未平仓交易
 * @param {Function} getPriceFunc - 获取当前价格的函数
 * @returns {Array} 需要退出的交易列表
 */
export async function checkAllExits(openTrades, getPriceFunc) {
  const exitsNeeded = [];

  for (const trade of openTrades) {
    try {
      const currentPrice = await getPriceFunc(trade.token_id || trade.condition_id);
      if (currentPrice === null) continue;

      const exitCheck = checkExit(trade, currentPrice);
      
      if (exitCheck.shouldExit) {
        exitsNeeded.push({
          trade,
          ...exitCheck
        });
      }
    } catch (err) {
      console.error(`[ExitManager] Error checking trade ${trade.id}:`, err.message);
    }
  }

  // 按紧急程度排序
  const urgencyOrder = { critical: 0, high: 1, medium: 2, low: 3 };
  exitsNeeded.sort((a, b) => urgencyOrder[a.urgency] - urgencyOrder[b.urgency]);

  return exitsNeeded;
}

/**
 * 执行退出
 * @param {Object} trade - 交易对象
 * @param {Object} db - 数据库连接
 * @param {string} reason - 退出原因
 * @param {number} exitPrice - 退出价格
 */
export async function executeExit(trade, db, reason, exitPrice) {
  const entryPrice = Number(trade.entry_price);
  const cost = Number(trade.cost);
  const quantity = Number(trade.quantity);
  const side = trade.side;

  // 计算退出收益
  let exitValue;
  if (side === 'buy_yes') {
    exitValue = exitPrice * quantity;
  } else if (side === 'buy_no') {
    exitValue = (1 - exitPrice) * quantity;
  } else {
    exitValue = exitPrice * quantity;
  }

  const pnl = exitValue - cost;

  // 关闭交易
  await db.closeTrade(trade.id, exitPrice, pnl, reason);

  console.log(`[ExitManager] Closed trade ${trade.id}: ${reason} | P&L: $${pnl.toFixed(2)}`);

  return { exitValue, pnl };
}

export default {
  EXIT_CONFIG,
  checkExit,
  checkAllExits,
  executeExit
};
