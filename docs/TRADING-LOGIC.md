# Poly Asymmetric — 交易逻辑文档 v3

> 最后更新: 2026-02-05 | 基于研究报告修订

## 核心发现（颠覆性修正）

### 1. 费用结构修正 ❗

**之前错误**: 5% per side = 10% round trip

**实际情况**: **Polymarket 标准市场 0% 交易费！**

| 平台 | 费用结构 |
|------|----------|
| Polymarket (标准) | **0%** |
| Polymarket US | 0.10% taker |
| Kalshi | 0.6%-1.75% |
| PredictIt | 10% profits + 5% withdrawal |

**真实成本** = Bid-Ask Spread (通常 1-3%)

```javascript
// 正确的 EV 计算
effectiveCost = marketPrice + (spread / 2)    // 入场：跨越 spread
effectiveRevenue = 1.0 - (spread / 2)          // 出场：卖回
EV = P(true) × netProfit - P(false) × netLoss
minEdge ≈ 1.5-3% (spread-driven, not fee-driven)
```

### 2. 退出策略是生存关键 ❗

**案例**: beachboy4 — 51% 胜率却亏损 $2M
- 原因：没有止损，让亏损仓位"归零结算"
- 教训：**有纪律的快速退出是盈利关键**

**swisstony 案例**: $3.7M 盈利
- 平均每笔利润: $156
- 从不长期持仓
- 亚秒级退出

---

## 一、风控铁律（不可违反）

| 规则 | 阈值 | 触发动作 |
|------|------|----------|
| 最大总敞口 | 80% 资金 ($8,000) | REJECT 新订单 |
| 最大策略敞口 | 25% 资金 ($2,500) | REJECT 策略订单 |
| 最大持仓数 | 25 笔 | REJECT 所有新订单 |
| 最大单笔 | 2% 资金 ($200) | REJECT 订单 |
| 日亏损限制 | 5% 资金 ($500) | HALT 所有交易 |
| 最低 EV | 3% (扣除 spread) | REJECT |
| 最低置信度 | 50% | REJECT |

---

## 二、退出策略配置

### 止盈（Take Profit）— % of max possible profit

| 策略 | 止盈比例 | 理由 |
|------|----------|------|
| NegRisk Arbitrage | 50-70% | 套利 spread 压缩时退出 |
| Black Swan | 30% | 高波动，早锁利 |
| Multi-Outcome | 50% | 组合对冲 |
| Short Low | 70% | 低风险可以持久 |
| Breakout | 50% | 动量型，用 trailing stop |

### 止损（Stop Loss）— % of position value

| 策略 | 止损比例 | 理由 |
|------|----------|------|
| NegRisk Arbitrage | 2.5% | 低风险策略严格止损 |
| Black Swan | 25% | 高方差容忍 |
| Multi-Outcome | 15% | 中等 |
| Short Low | 20% | 尾部风险 |
| Breakout | 12% | 动量失效快速止损 |

### 时间退出

| 规则 | 阈值 |
|------|------|
| 最长持仓 | 7 天 (168h) |
| 解决前退出 | 48 小时 |
| 体育赛事 | 开始前 2 小时 |
| 套利 | 最多 24 小时 |
| 突破 | 最多 4 小时 |

### Edge 消失退出

| 策略 | 最低 Edge 阈值 |
|------|---------------|
| Arbitrage | 0.5% |
| Directional | 3% |
| Black Swan | 10% |

---

## 三、仓位管理

### Kelly Criterion (分数 Kelly)

**完整 Kelly 风险**: 33% 概率在翻倍前先腰斩！

| 置信度 | Kelly 分数 | 适用场景 |
|--------|-----------|----------|
| 高置信 | 0.50 (半 Kelly) | 验证过的 edge，校准模型 |
| 中置信 | 0.25 (四分之一 Kelly) | 标准交易 |
| 低置信 | 0.10-0.15 | AI ensemble 有已知偏差 |

```javascript
// 二元预测市场简化 Kelly
f* = (adjusted_prob - market_price) / (1 - market_price)

// 概率 shrinkage（减少过度自信）
adjusted_prob = 0.45 × AI_estimate + 0.55 × Market_Price

// 高概率额外折扣
if (AI_estimate > 0.70) adjusted_prob *= 0.90  // 10% haircut
```

### 仓位分级

| 等级 | 条件 | 仓位上限 |
|------|------|----------|
| 🟢 高置信 | EV≥15%, 置信≥70% | 2% ($200) |
| 🟡 标准 | EV≥8%, 置信≥60% | 1% ($100) |
| 🟠 低置信 | EV≥3%, 置信≥50% | 0.5% ($50) |
| 🔴 不做 | EV<3% 或 置信<50% | $0 |

---

## 四、LLM 概率校准

### 已知偏差

- **过度自信**: LLM 高估正确概率 20-60%
- **顺从偏差**: 预测偏向 >50%
- **高概率退化**: >70% 置信度校准特别差
- **领域差异**: 政治 > 经济/金融

### 校准实现

1. **Platt Scaling**: 用历史预测 vs 结果训练 sigmoid
2. **模型共识过滤**: 只有 3 模型差异 ≤10% 才交易
3. **高概率折扣**: >70% 估计打 10-15% 折扣

### 入场检查清单

```python
checks = {
    'min_volume': market.daily_volume >= 10000,
    'max_spread': market.spread <= 0.03,      # 3%
    'min_edge': (ai_estimate - market.price) >= 0.05,  # 5% raw
    'model_agreement': (max(models) - min(models)) <= 0.10,
    'liquidity': market.depth > position_size * 5,
}
```

---

## 五、Portfolio Heat 系统

| Heat Level | 敞口/资金 | 仓位乘数 |
|------------|----------|----------|
| Cold | <30% | 1.5× (可超基本限制) |
| Normal | 30-50% | 1.0× (标准限制) |
| Warm | 50-70% | 0.5× (减半) |
| Hot | 70-85% | 0.25× (减 75%) |
| Critical | >85% | 0× (禁止新仓) |

---

## 六、NegRisk 套利优化

### 最小盈利 spread

| 交易规模 | 最小 Spread |
|----------|------------|
| $100 | 3.0% |
| $500 | 2.5% |
| $1,000+ | 2.2% |

### 执行时机

- 套利机会持续 **30-60 秒**
- 专业做市商目标 **<10ms** 延迟
- Polymarket WebSocket **<50ms** 延迟
- 建议部署在靠近 Polygon 节点的服务器 (Amsterdam)

---

## 七、熔断机制

```python
CIRCUIT_BREAKERS = {
    'daily_loss_limit_pct': 0.05,     # 日亏 5% 停止
    'leverage_trigger': 1.0,          # 杠杆 100% 触发
    'position_count_trigger': 28,     # 持仓 28 笔警告
    'consecutive_losses': 3,          # 连亏 3 笔冷却 2h
}
```

---

## 八、完整退出配置模板

```javascript
export const EXIT_CONFIG = {
  // 止盈 (% of max possible profit)
  takeProfit: {
    negrisk_arb: 0.50,
    black_swan: 0.30,
    multi_outcome: 0.50,
    short_low: 0.70,
    breakout: 0.50,
  },

  // 止损 (% of position value)
  stopLoss: {
    negrisk_arb: 0.025,
    black_swan: 0.25,
    multi_outcome: 0.15,
    short_low: 0.20,
    breakout: 0.12,
  },

  // 时间限制
  time: {
    maxHoldHours: 168,
    resolutionBufferHours: 48,
    maxHoldByStrategy: {
      negrisk_arb: 24,
      breakout: 4,
      black_swan: 168,
      short_low: 72,
    }
  },

  // Edge 消失阈值
  minEdge: {
    negrisk_arb: 0.005,
    black_swan: 0.10,
    directional: 0.03,
  },
};
```

---

## 九、关键教训

1. **费用不是主要成本** — Polymarket 0% 费用，spread 才是成本
2. **退出比入场更重要** — beachboy4 亏 $2M 证明
3. **LLM 过度自信** — 必须 shrinkage + 高概率折扣
4. **Kelly 太激进** — 用 0.25× 分数 Kelly
5. **时间是敌人** — 预言机风险、解决延迟
6. **速度是护城河** — 套利需要 <150ms 执行

---

_文档版本: v3.0 | 2026-02-05 | 基于研究报告全面修订_
