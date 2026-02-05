# Poly Asymmetric — 系统架构文档

## 一、项目定位

**目标**: 在 Polymarket 大型事件市场中捕捉非对称定价机会。不预测结果，而是发现概率定价的偏差，赚"市场认知修正"的钱。

**核心理念**:
- 不做量化擅长的事（BTC价格、短期数值预测）
- 捕捉大型事件中的黑天鹅潜力和心理偏差
- 少出手、高胜率、高ROI
- Paper trading 验证策略，再考虑实盘

---

## 二、系统架构

```
┌─────────────┐     ┌──────────────┐     ┌─────────────┐     ┌───────────┐
│  Polymarket  │────→│   Scanner    │────→│   Gemini    │────→│  Paper    │
│  Gamma API   │     │  (Layer 1+2) │     │  Analyzer   │     │  Trader   │
└─────────────┘     └──────┬───────┘     └──────┬──────┘     └─────┬─────┘
                           │                     │                   │
                           └─────────┬───────────┘                   │
                                     ▼                               ▼
                              ┌─────────────┐              ┌──────────────┐
                              │  PostgreSQL  │◄─────────────│  Dashboard   │
                              │  (记录一切)   │              │  (port 3002) │
                              └─────────────┘              └──────────────┘
```

**数据流**: 每 5 分钟自动运行一次完整 pipeline

---

## 三、模块详解

### 3.1 Scanner (`src/scanner/market-scanner.js`)

**职责**: 从 Polymarket 全量事件中筛选出值得 AI 分析的候选市场

**Layer 1 — 事件级过滤**:
- 总交易量 ≥ $1M（大型事件）
- 24h 交易量 ≥ $50k（活跃事件）
- 按 volume24hr 降序扫描，最多 200 个事件

**Layer 2 — 市场级信号检测**:
- 24h 交易量 ≥ $10k，流动性 ≥ $20k
- 距到期 ≥ 3 天（避免价格自然收敛区）
- **极端低价信号**: 0.5¢ - 15¢ 的合约（非对称甜蜜区）
- **多结果市场**: 15¢ - 25¢ 也纳入评估
- **价格扰动信号**: 24h 价格变动 ≥ 5%
- **成交量异常**: 24h 成交量 > 5x 流动性

**评分系统**:
- 极端低价: +20~35 分（越低越高分）
- 价格扰动: +30~90 分（按变动幅度）
- 成交量异常: +10~20 分
- 关键词加分: 高不确定性词汇 (nominate/invade/strike 等) +15
- 类别权重: 地缘政治/经济/政治 ×2.0, 科技 ×1.5, 体育/社交 ×0.5
- 流动性/成交量 log 加分

**去重**: 同一事件的多个子市场只保留最高分的一个

**当前表现**: 5 秒扫描 ~190 事件、~3700 市场 → ~30 个候选

### 3.2 Gemini Analyzer (`src/analyzer/gemini-analyzer.js`)

**职责**: 对 Scanner 输出的 top 10 候选做独立概率评估

**模型**: Gemini 2.0 Flash（快速、低成本）

**输入**: 市场问题、规则描述、当前赔率、成交量、流动性、距到期天数、Scanner 评分和原因

**输出（结构化 JSON）**:
- `estimatedProbability`: 独立概率评估 [0.05, 0.95]
- `confidence`: 置信度 [0, 1]
- `reasoning`: 2-3 句具体分析
- `key_factors`: 关键因素数组（因素/影响方向/确定性）
- `base_rate`: 类似历史事件的基准概率
- `information_gap`: 缺失的关键信息
- `catalysts`: 可能推动价格上下的催化剂
- `volatility_potential`: 波动潜力（high/medium/low）
- `recommendation`: buy_yes / buy_no / pass

**概率压缩**: 硬限 [5%, 95%]，Gemini 的极端概率不可信

**Edge 计算**: `edge = geminiProbability - marketYesPrice`

**阈值**:
- 最低 edge: 20%（宁可不做，不可乱做）
- 最低 confidence: 65%

### 3.3 Paper Trader (`src/executor/paper-trader.js`)

**职责**: 基于 Gemini 信号执行模拟交易

**分级仓位**:
- Edge ≥ 30% + Confidence ≥ 80% → $100（满仓）
- Edge ≥ 20% + Confidence ≥ 70% → $70
- Edge ≥ 15% + Confidence ≥ 60% → $50
- Edge ≥ 10% + Confidence ≥ 50% → $30
- 其他 → 不交易

**风控**:
- 单笔最大 $100
- 总敞口 $1,000
- 最多 10 笔同时持仓
- 止盈: 3x 买入价
- 止损: -50%
- 最长持仓: 30 天

### 3.4 Dashboard (`src/dashboard/`)

**端口**: 3002（仅 localhost）

**功能**:
- Opportunities tab: 最近发现的机会，按评分排序
- Trades tab: 所有 paper trades，P&L 汇总
- Scans tab: 扫描历史，每轮统计
- 30 秒自动刷新

### 3.5 Database (`src/db/`)

**PostgreSQL** `poly_asymmetric`

**表结构**:
- `scan_runs`: 每轮扫描的元数据（开始/完成时间、统计）
- `market_snapshots`: 市场价格快照（价格历史追踪）
- `opportunities`: 发现的机会（Scanner + Gemini 分析结果）
- `paper_trades`: 模拟交易记录
- `price_alerts`: 价格异动警报

---

## 四、配置参数 (`src/config/defaults.js`)

所有阈值均可通过环境变量覆盖:

**Scanner**:
- `minEventVolume`: $1M
- `minLiquidity`: $20k
- `minDaysToExpiry`: 3 天
- `extremeLowPrice`: 15¢ 以下视为极端低价
- `categoryWeights`: 按事件类别调整权重

**Analyzer**:
- `minEdge`: 20%
- `minConfidence`: 65%
- `probClampMin/Max`: [5%, 95%]

**Executor**:
- `maxPositionPerMarket`: $100
- `maxTotalExposure`: $1,000
- `takeProfitMultiple`: 3x
- `stopLossPercent`: 50%

---

## 五、当前状态

- ✅ 系统运行中（systemd `poly-asymmetric.service`）
- ✅ 每 5 分钟自动扫描 + 分析
- ✅ 220+ 条机会已记录
- ✅ 0 笔 open trades（观测模式）
- ✅ 2 笔已关闭 trades（Thai election + Fed Chair → 分析质量不足，主动关闭）
- ❌ 端口 3002 仅 localhost，远程无法直接访问

---

## 六、已知问题 & 待优化

1. **⚠️ 仅扫描极端低价 (≤15¢)**: 忽略了高价合约 (≥90¢) 买 NO 的机会
2. **⚠️ 事件去重过于激进**: 同一事件只保留 1 个子市场，但用户指出应该分析所有子市场来寻找流动性和被忽视的答案
3. **⚠️ 缺少黑天鹅专项**: 没有针对 "高确定性事件可能反转" 的检测逻辑
4. **无新闻注入**: Gemini 可能不知道最近发生的事，影响时效性分析
5. **无 Brier Score**: 无法量化 Gemini 预测准确率
6. **无 maxDaysToExpiry**: 2028 大选等超远期市场也在扫描
