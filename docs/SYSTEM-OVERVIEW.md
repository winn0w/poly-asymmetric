# Poly Asymmetric v2 — 系统框架与判断逻辑

> 最后更新: 2026-02-05 01:50 UTC
> 状态: Paper Trading 运行中，每 5 分钟自动扫描

---

## 目录
1. [核心理念](#1-核心理念)
2. [系统架构](#2-系统架构)
3. [三条分析流](#3-三条分析流)
4. [Scanner — 市场扫描器](#4-scanner--市场扫描器)
5. [Gemini Analyzer — AI 概率评估](#5-gemini-analyzer--ai-概率评估)
6. [Paper Trader — 交易执行](#6-paper-trader--交易执行)
7. [配置参数](#7-配置参数)
8. [数据库设计](#8-数据库设计)
9. [首轮运行结果](#9-首轮运行结果)
10. [已知问题与改进方向](#10-已知问题与改进方向)

---

## 1. 核心理念

**不预测结果，捕捉认知偏差。**

- 我们不与量化公司竞争数值预测（BTC 价格、CPI 数据等）
- 我们寻找的是：**概率可能随时间大幅波动的事件**
- 即使市场定价 95%，只要存在合理的反转路径，5¢ 的 NO 就有价值
- 核心优势在于：识别黑天鹅潜力、人群心理偏差、被忽视的答案
- 质量 > 数量：宁可错过，不可乱做

---

## 2. 系统架构

```
                    ┌──────────────────────────────────┐
                    │        Polymarket Gamma API       │
                    │   ~200 事件 / ~4000 个子市场       │
                    └──────────────┬───────────────────┘
                                   │
                    ┌──────────────▼───────────────────┐
                    │           Scanner                 │
                    │   Layer 1: 事件级过滤 (量/活跃度)   │
                    │   Layer 2: 市场级信号检测           │
                    │                                   │
                    │   输出三种候选类型:                  │
                    │   ├─ extreme_low  (低价合约)       │
                    │   ├─ black_swan   (高确定性反转)    │
                    │   └─ multi_outcome (多结果事件)     │
                    └─────┬──────────┬──────────┬───────┘
                          │          │          │
              ┌───────────▼──┐ ┌────▼──────┐ ┌─▼───────────┐
              │  Stream 1:   │ │ Stream 2: │ │  Stream 3:  │
              │  标准概率评估  │ │ 魔鬼辩护人 │ │  分布偏差分析 │
              │  (Gemini)    │ │ (Gemini)  │ │  (Gemini)   │
              └──────┬───────┘ └────┬──────┘ └──────┬──────┘
                     │              │               │
                     └──────────────┼───────────────┘
                                    │
                    ┌───────────────▼──────────────────┐
                    │          Paper Trader             │
                    │   分级仓位 / 止盈止损 / 风控        │
                    └───────────────┬──────────────────┘
                                    │
                    ┌───────────────▼──────────────────┐
                    │     PostgreSQL + Dashboard        │
                    │   记录一切 / 实时展示 / 历史追踪     │
                    └──────────────────────────────────┘
```

---

## 3. 三条分析流

### Stream 1: Extreme Low（低价合约捕捉）

**目标**: 寻找被市场严重低估的合约（0.5¢ - 15¢）

**逻辑**: 
- 如果一个合约只卖 5¢，但真实概率是 25%，那就有 5x 的期望回报
- Scanner 找到低价合约 → Gemini 独立评估真实概率 → 计算 edge

**Gemini Prompt 策略**: 标准概率评估
- 要求独立于市场价格的概率判断
- 强制输出 key_factors（每个因素的影响方向和确定性）
- 要求给出 base_rate（类似历史事件的基准概率）
- 要求列出 information_gap（缺失的关键信息）
- 要求评估 volatility_potential 和 key_variables

**判定条件**:
- Edge ≥ 20%（Gemini 概率 - 市场价格）
- Confidence ≥ 65%
- 概率硬限 [5%, 95%]（Gemini 的极端概率不可信）

### Stream 2: Black Swan（黑天鹅反转检测）🦢

**目标**: 在市场高度确定的事件（YES ≥ 85¢）中寻找被忽视的反转可能

**逻辑**:
- 市场定价 95% 的事件，买 NO 只需 5¢
- 如果存在合理的反转路径，即使概率只有 15-20%，期望回报也是正的
- 人群心理倾向于过度确信 → 黑天鹅被系统性低估

**Gemini Prompt 策略**: Devil's Advocate（魔鬼辩护人）模式
- **不问** "YES 的概率是多少"
- **问**: "假设市场共识（95%）是错的，构建一个最可能导致 NO 结果的情景"
- 要求输出:
  - `reversal_scenario`: 详细的反转路径（3-5 句）
  - `reversal_plausibility`: 反转可能性评分 (0-1)
  - `key_vulnerabilities`: YES 论点的具体弱点（严重程度/可能性）
  - `historical_precedent`: 类似"确定"事件是否曾经反转
  - `catalysts_for_reversal`: 可能触发反转的具体事件

**判定条件**:
- 反转可能性 ≥ 15%
- Gemini 推荐 buy_no
- 评估置信度 ≥ 40%

**关键洞察**: 如果 Gemini 连一个合乎逻辑的反转情景都构建不出来，那 95% 确实是扎实的。但如果能给出清晰的（虽低概率但非不可能的）路径，那 NO 就有非对称价值。

### Stream 3: Multi-Outcome（多结果事件分布分析）🎯

**目标**: 在多选项事件中找到被市场忽视的答案

**逻辑**:
- 多选项事件（如"谁会成为下一任 Fed Chair?"有 10+ 个选项）
- 大部分流动性集中在热门选项，冷门选项往往**无人问津**
- "无人问津" = 定价不充分 = 可能被严重 mispriced
- 把整个事件的所有子市场打包给 Gemini，要求评估完整概率分布

**Gemini Prompt 策略**: 分布偏差分析
- 输入所有子市场的当前定价
- 要求 Gemini 独立估算所有选项的概率分布（总和约 100%）
- 找出 Gemini 分布与市场分布**差异最大的点**
- 特别关注"市场定价 2¢ 但 Gemini 认为 10%"的选项

**判定条件**:
- 最大分布偏差 ≥ 8%
- Confidence ≥ 65%
- 推荐非 pass

**优势**: 通过分析完整分布，能发现单独看一个市场看不到的机会。

---

## 4. Scanner — 市场扫描器

### Layer 1: 事件级过滤

| 过滤条件 | 阈值 | 原因 |
|---------|------|------|
| 总交易量 | ≥ $1M | 只看大型事件 |
| 24h 交易量 | ≥ $50k | 确保活跃 |
| 最多扫描 | 200 个事件 | API 限制 + 效率 |

### Layer 2: 市场级过滤与信号检测

**硬过滤**:

| 过滤条件 | 阈值 | 原因 |
|---------|------|------|
| 流动性 | ≥ $20k | 确保可交易 |
| 距到期 | ≥ 3 天 | 避免价格自然收敛区 |
| 距到期 | ≤ 365 天 | 排除超远期（如 2028 大选） |
| 数值预测 | 跳过 | 避开量化友好市场 |

**信号检测**:

#### Signal 1: 极端低价 🔴
```
条件: 价格在 0.5¢ - 15¢ 之间
评分: 20 + (极端度 × 15) 分
逻辑: 越便宜 → 非对称回报越大
```

#### Signal 2: 价格扰动 ⚡
```
条件: 24h 价格变动 ≥ 5%
评分: 30 × min(变动幅度/10%, 3) 分
逻辑: 突然大幅变动 = 可能的 mispricing 事件
```

#### Signal 3: 成交量异常 📊
```
条件: 24h 成交量 > 5x 流动性
评分: 10 × min(比率/10, 2) 分
逻辑: 异常活动 = 有人知道什么我们不知道的
```

#### Signal 4: 高不确定性关键词 🔑
```
HIGH (+15/词, 最多2): nominate, ban, invade, strike, sanction, default, impeach, declare war, emergency
MEDIUM (+8/词, 最多2): approve, reject, resign, arrest, indict, summit, negotiate
LOW (+3/词, 最多3): announce, propose, investigate, review, delay
```

#### Signal 5: 黑天鹅候选 🦢
```
条件: YES ≥ 85¢ 且 NO ≤ 20¢ (二元市场)
评分: (YES价格 - 0.80) × 100 + 时间奖励 + 类别权重
逻辑: 高确定性事件的反转 = 巨大非对称回报
```

### 类别权重系统

| 类别 | 权重 | 原因 |
|------|------|------|
| 地缘政治 | ×2.0 | 变数多，黑天鹅频发 |
| 经济 | ×2.0 | 政策变化不可预测 |
| 政治 | ×2.0 | 人心难测 |
| 科技 | ×1.5 | 创新突破难预测 |
| Crypto | ×1.0 | 已排除大部分 |
| 其他 | ×1.0 | 基准 |
| 体育 | ×0.5 | 量化友好，信息充分 |
| 社交 | ×0.5 | 噪音多 |

### 数值预测过滤（避开量化）

自动跳过以下类型的市场:
- "Will X be above/below $Y?" — 价格目标类
- "Will CPI/GDP be above X%?" — 经济数据类
- BTC/ETH/crypto 价格预测类

这些市场是量化交易公司的强项，我们没有优势。

### 多结果事件检测

当一个事件有 ≥ 3 个子市场时，打包为 event_bundle:
- 计算"被忽视答案"数量（低价 + 低于平均成交量的 30%）
- 被忽视答案越多 → 评分越高
- 最多分析 15 个子市场/事件

---

## 5. Gemini Analyzer — AI 概率评估

### 模型配置
- **模型**: Gemini 2.0 Flash（快速 + 低成本，适合高频分析）
- **温度**: 0.3（偏保守，减少幻觉）
- **并发**: 2 个请求同时（避免 rate limit）
- **间隔**: 2 秒/批次

### 概率压缩
```
Gemini 原始输出 → clamp 到 [5%, 95%]
```
**原因**: Gemini 经常给出极端概率（如 1% 或 99%），这在预测市场中几乎总是不可靠的。任何事件都有至少 5% 的不确定性。

### Edge 计算
```
Standard:    edge = gemini_probability - market_yes_price
Black Swan:  edge = reversal_plausibility - market_no_price  
Multi-Outcome: edge = gemini_estimate - market_price (per outcome)
```

### 分析流程优先级
1. **Stream 1**: Top 10 extreme_low 候选（按事件去重，避免浪费 API）
2. **Stream 2**: Top 5 black_swan 候选
3. **Stream 3**: Top 3 event_bundles（token 消耗大，限制数量）

### Prompt 设计核心原则
1. **强制结构化输出**: 所有 prompt 要求返回 strict JSON
2. **独立评估**: 明确要求忽略市场价格，给出独立判断
3. **校准意识**: 缺少信息时必须降低 confidence
4. **Base Rate 思维**: 先考虑类似事件的历史基准概率
5. **信息差意识**: 明确标注自己缺少的关键信息

---

## 6. Paper Trader — 交易执行

### 分级仓位模型

| Edge | Confidence | 仓位 | 金额 |
|------|------------|------|------|
| ≥ 30% | ≥ 80% | 100% | $100 |
| ≥ 20% | ≥ 70% | 70% | $70 |
| ≥ 15% | ≥ 60% | 50% | $50 |
| ≥ 10% | ≥ 50% | 30% | $30 |
| < 10% | any | 0% | 不交易 |

**设计原则**: Edge 越大 + 置信度越高 → 仓位越大。这不是 Kelly Criterion（因为 Gemini 概率不够精确），而是"承认不精确"的分级模型。

### 风控参数

| 参数 | 值 | 说明 |
|------|-----|------|
| 单笔最大 | $100 | 任何单笔交易不超过 $100 |
| 总敞口 | $1,000 | 所有持仓总成本不超过 $1k |
| 最多持仓 | 10 笔 | 限制同时开仓数 |
| 止盈 | 3x 买入价 | 价格涨到 3 倍就卖 |
| 止损 | -50% | 价格跌 50% 就割 |
| 最长持仓 | 30 天 | 超时强制退出 |

### 退出逻辑
每 5 分钟检查所有持仓:
1. 当前价格 ≥ 入场价 × 3 → **止盈**
2. 当前价格 ≤ 入场价 × 0.5 → **止损**
3. 持仓超过 30 天 → **超时退出**
4. 市场结算 → **按结算价退出**

---

## 7. 配置参数

所有参数均在 `src/config/defaults.js` 中，可通过环境变量覆盖:

```javascript
// Scanner
minEventVolume:      1,000,000   // 事件最低总量
minLiquidity:        20,000      // 市场最低流动性
minDaysToExpiry:     3           // 最少到期天数
maxDaysToExpiry:     365         // 最多到期天数
extremeLowPrice:     0.15        // 低价上限 (15¢)
blackSwanMinYesPrice: 0.85       // 黑天鹅 YES 最低价 (85¢)
skipNumericalPredictions: true   // 跳过数值预测

// Analyzer
minEdge:             0.20        // 最低 edge (20%)
minConfidence:       0.65        // 最低置信度 (65%)
probClampMin:        0.05        // 概率下限 (5%)
probClampMax:        0.95        // 概率上限 (95%)
blackSwanMinPlausibility: 0.15   // 黑天鹅最低反转可能性 (15%)
multiOutcomeMinDivergence: 0.08  // 多结果最低分布偏差 (8%)

// Executor
maxPositionPerMarket: 100        // 单笔最大 ($100)
maxTotalExposure:    1,000       // 总敞口 ($1,000)
takeProfitMultiple:  3.0         // 止盈倍数
stopLossPercent:     0.50        // 止损百分比
maxHoldingDays:      30          // 最长持仓天数
```

---

## 8. 数据库设计

### 表结构

**scan_runs** — 每轮扫描的元数据
```
id, started_at, finished_at, events_scanned, markets_scanned,
candidates_found, duration_ms, status, error_message, config
```

**market_snapshots** — 价格快照（用于速度/加速度计算）
```
id, market_id, event_id, yes_price, no_price,
volume_24h, liquidity, snapshot_at
```

**opportunities** — 发现的机会
```
id, scan_run_id, market_id, event_id, event_title, market_question,
category, candidate_type,
yes_price, no_price, volume_24h, liquidity, days_to_expiry,
scanner_score, scanner_signals, scanner_reason,
gemini_probability, gemini_confidence, gemini_reasoning,
gemini_recommendation, gemini_catalysts, gemini_edge,
gemini_key_factors, gemini_base_rate, gemini_info_gap, gemini_volatility,
status, created_at
```

**paper_trades** — 模拟交易
```
id, opportunity_id, market_id, event_title, market_question,
side, entry_price, quantity, cost, candidate_type,
gemini_edge, gemini_confidence,
exit_price, exit_revenue, exit_reason, pnl, roi,
opened_at, closed_at, status
```

---

## 9. 首轮运行结果 (v2)

### Scanner 表现
```
扫描时间:  ~3 秒
事件数:    191 个
市场数:    3,866 个
结果:
  - extreme_low:   185 个候选
  - black_swan:    10 个候选
  - event_bundles: 55 个候选
跳过:
  - 即将到期:      929 个
  - 太远:          539 个 (>365天)
  - 数值预测:      91 个 (量化友好)
```

### Gemini 分析结果
```
Stream 1 (Standard):     10 analyzed → 0 tradeable (edge 不够)
Stream 2 (Black Swan):    4 analyzed → 2 tradeable! 🦢
Stream 3 (Multi-Outcome): 3 analyzed → 0 (JSON 截断问题，已修复)
```

### 首批 Paper Trades (Black Swan)

**Trade 1**: 🦢 US strike Somalia
```
事件: "Will the US strike Somalia next?"
方向: buy_no (赌不会打索马里)
入场价: 0.1¢
Edge: 34.9%
仓位: $100 (满仓 — edge 大 + 置信度高)
潜在回报: 如果 NO 赢 → ~1000x
Gemini 反转理由: 美军近期重心在中东，对索马里的军事行动缺乏政治动力
```

**Trade 2**: 🦢 Fed Chair Warsh
```
事件: "Will Trump nominate Kevin Warsh as next Fed chair?"
方向: buy_no (赌不提名 Warsh)
入场价: 2.9¢
Edge: 19.1%
仓位: $50
潜在回报: 如果 NO 赢 → ~34x
Gemini 反转理由: Warsh 虽然是前任候选人，但 Trump 可能因政治考量转向其他人选
```

---

## 10. 已知问题与改进方向

### 🔴 高优先级

1. **Multi-Outcome JSON 截断** — Gemini 返回的多结果分析被截断
   - 状态: 已将 maxOutputTokens 提高到 8192，等待下轮验证

2. **Gemini 知识截止日期** — 时效性事件可能缺少最新信息
   - 计划: 注入新闻摘要到 prompt 中

3. **Dashboard 远程访问** — 端口 3002 只绑定 localhost
   - 方案: SSH 隧道 / Nginx 反代 / Discord 推送

### 🟡 中优先级

4. **Brier Score 追踪** — 无法量化 Gemini 预测准确率
   - 需要积累数据，等市场结算后计算
   
5. **新闻注入** — 时效性分析需要最新新闻
   - 计划: 调用新闻 API → 注入到 Gemini prompt

6. **交易记录分析** — 需要按 candidate_type 分析胜率/ROI

### 🟢 低优先级

7. **价格速度/加速度** — 需要积累足够快照数据后才能计算
8. **Gemini 模型升级** — 可考虑对高价值分析使用更强模型
9. **Alert 系统** — 当发现高质量机会时主动通知

---

## 附录: 技术细节

### 文件结构
```
~/poly-asymmetric/
├── .env                          # API keys
├── src/
│   ├── config/defaults.js        # 所有可配置参数
│   ├── scanner/
│   │   ├── market-scanner.js     # 三类候选检测
│   │   └── polymarket-api.js     # Polymarket Gamma API 封装
│   ├── analyzer/
│   │   └── gemini-analyzer.js    # 三条分析流 (standard/black_swan/multi_outcome)
│   ├── executor/
│   │   └── paper-trader.js       # 分级仓位 + 风控
│   ├── db/
│   │   ├── db.js                 # PostgreSQL 连接和查询
│   │   └── schema.sql            # 表结构定义
│   ├── dashboard/
│   │   ├── server.js             # Express 服务器
│   │   └── public/index.html     # 前端页面
│   └── index.js                  # 主编排器
├── docs/
│   └── SYSTEM-OVERVIEW.md        # 本文档
└── README.md
```

### 运行环境
- **服务器**: AWS VPS (新加坡), Ubuntu arm64
- **Node.js**: v22.22.0
- **PostgreSQL**: 16 (localhost:5432)
- **Systemd**: `poly-asymmetric.service`
- **Gemini**: 2.0 Flash (`gemini-2.0-flash`)

### API 依赖
- **Polymarket Gamma API**: `https://gamma-api.polymarket.com` — 无需认证
- **Google Gemini API**: 需要 `GEMINI_API_KEY`
