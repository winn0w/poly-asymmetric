# Poly Asymmetric v3 — 系统架构文档

> 📋 Claude + Gemini 联合审计
> 📅 2026-02-05
> 🔄 版本: v3.1

---

## 一、系统概览

### 1.1 架构图

```
┌─────────────┐     ┌──────────────┐     ┌─────────────────┐     ┌───────────┐
│  Polymarket │────→│   Scanner    │────→│    Ensemble     │────→│   Safe    │
│  Gamma API  │     │  (5 Streams) │     │ Gemini+Kimi+Claude│   │  Trader   │
└─────────────┘     └──────┬───────┘     └────────┬────────┘     └─────┬─────┘
                           │                       │                     │
       ┌───────────────────┴───────────────────────┴─────────────────────┘
       ▼                   ▼                       ▼
┌─────────────┐     ┌─────────────┐        ┌──────────────┐
│    Grok     │     │  PostgreSQL │◄───────│  Dashboard   │
│ (X/Twitter) │     │  poly_asymmetric│    │  :3002       │
└─────────────┘     └─────────────┘        └──────────────┘
```

### 1.2 数据流

每 5 分钟自动运行：
1. **Scanner** 从 Polymarket API 拉取事件
2. **5 Streams** 并行检测不同类型的机会
3. **Ensemble** 3 模型分析候选机会
4. **Grok** 补充 X/Twitter 实时新闻
5. **Risk Control** 检查风控规则
6. **Safe Trader** 执行或拒绝开仓
7. **Dashboard** 展示结果

---

## 二、5 大分析流 (Streams)

| Stream | 名称 | 策略 | 信号条件 | 敞口上限 |
|--------|------|------|----------|----------|
| 0️⃣ | NegRisk 套利 | 无风险套利 | 所有 YES 之和 < 100% | 25% |
| 1️⃣ | Black Swan | 买 NO | YES ≥ 85¢ 但有反转可能 | 10% |
| 2️⃣ | Multi-Outcome | 分布偏差 | ≥3 子市场概率分布异常 | 15% |
| 3️⃣ | Short Low | 做空低价 | YES ≤ 10¢ 且 AI 认为 ≤ 5% | 10% |
| 4️⃣ | Breakout | 新闻驱动 | Grok 检测到重大新闻 | 10% |

### 2.1 Stream 0: NegRisk 套利

**原理**: Polymarket 多结果市场中，所有 YES 价格之和应该 = 100%。如果 < 100%，存在无风险套利机会。

**入场条件**:
- 套利利润 ≥ 2.5%（扣除手续费后）
- 总流动性 ≥ $50,000
- 不是体育/加密市场（洗盘风险高）

**为什么优先**: 纯数学，不依赖预测能力。

### 2.2 Stream 1: Black Swan

**原理**: 市场定价 95% 的事件，可能因黑天鹅事件反转。买便宜的 NO 合约。

**入场条件**:
- YES 价格 ≥ 85¢
- AI 评估反转概率 ≥ 15%
- 3 模型中至少 2 个同意
- 有明确的反转催化剂
- 到期时间 ≥ 7 天

### 2.3 Stream 2: Multi-Outcome

**原理**: 多结果市场中，被忽视的选项可能定价错误。

**入场条件**:
- 事件有 ≥ 3 个子市场
- 概率分布存在显著偏差
- AI 发现被低估的选项

### 2.4 Stream 3: Short Low

**原理**: 低价合约（YES ≤ 10¢）如果 AI 认为实际概率更低，可以"卖彩票"。

**入场条件**:
- YES 价格 ≤ 10¢
- AI 评估 YES 概率 ≤ 5%
- 不是 meme/病毒事件
- 到期时间 ≥ 30 天

### 2.5 Stream 4: Breakout

**原理**: 重大新闻可能导致价格突破。Grok 实时监控 X/Twitter。

**入场条件**:
- Grok 检测到重大新闻（severity ≥ 50%）
- 新闻尚未完全 priced in
- EV ≥ 8%（扣除手续费后）
- Ensemble 确认方向

---

## 三、AI 模型配置

### 3.1 三模型 Ensemble

| 模型 | 提供商 | 权重 | 特长 |
|------|--------|------|------|
| Gemini 2.0 Flash | Google | 40% | 快速分析、结构化输出 |
| Kimi K2 Thinking | Moonshot | 35% | 深度推理、中文理解 |
| Claude Sonnet | Anthropic | 25% | 验证、Devil's Advocate |

### 3.2 概率校准

**概率压缩**: [5%, 95%] — AI 的极端概率不可信

**Shrinkage 公式**:
```
shrunkProb = (rawProb - 0.5) × shrinkageFactor + 0.5
```

### 3.3 Ensemble 投票

- 3 模型独立分析
- 加权平均概率
- 至少 2 个同意才开仓

---

## 四、风控系统 (position-control.js)

### 4.1 铁律（不可逾越）

| 规则 | 限制 | 说明 |
|------|------|------|
| 总敞口 | ≤ 80% | $10k 资金 → 最多 $8k |
| 单策略敞口 | ≤ 25% | $10k 资金 → 每策略最多 $2.5k |
| 总持仓数 | ≤ 25 笔 | 硬性上限 |
| 最低 EV | ≥ 3% | 扣除 10% 手续费后 |
| 最低置信度 | ≥ 50% | AI 置信度 |
| 同市场冷却 | 4 小时 | 防止追涨杀跌 |
| 连亏冷却 | 2 小时 | 3 连亏后暂停 |

### 4.2 Stream 级别限制

| Stream | 最大持仓 | 最大敞口 |
|--------|----------|----------|
| negrisk_arb | 10 | 25% |
| black_swan | 5 | 10% |
| short_low | 10 | 10% |
| multi_outcome | 5 | 15% |
| breakout | 5 | 10% |

### 4.3 开仓检查流程

```javascript
async function safeOpenTrade(trade) {
  // 1. 计算 EV（含 10% 手续费）
  const ev = calculateEV(probability, price, 0.05);
  
  // 2. 计算仓位（基于 EV/置信度）
  const size = calculatePositionSize(ev, confidence, capital);
  
  // 3. 风控检查（9 项）
  const check = await canOpenTrade(trade, db, config);
  if (!check.allowed) {
    console.log(`[RISK] ⛔ BLOCKED: ${check.reasons}`);
    return null;
  }
  
  // 4. 执行开仓
  return db.openTrade(trade);
}
```

---

## 五、EV 计算

### 5.1 保守手续费

**使用 5% per side（10% 往返）**，理由：
- Polymarket taker fee 动态变化
- 价格接近 50/50 时费用更高
- 必须计入滑点/spread

### 5.2 计算公式

```
买入成本 = 市场价 × 1.05
卖出收益 = $1 × 0.95（如果赢）

净利润 = 卖出收益 - 买入成本
净亏损 = 买入成本

EV = P_win × 净利润 - P_lose × 净亏损
实际 Edge = EV / 买入成本
```

### 5.3 举例

市场价 YES = 10¢，我们估计 YES 概率 = 15%

```
买入成本 = 10¢ × 1.05 = 10.5¢
卖出收益 = 100¢ × 0.95 = 95¢
净利润 = 95¢ - 10.5¢ = 84.5¢
净亏损 = 10.5¢

EV = 0.15 × 84.5 - 0.85 × 10.5 = 12.7 - 8.9 = +3.8¢
实际 Edge = 3.8 / 10.5 = 3.6%
```

**结论**: 表面 5% edge，实际只有 3.6%。

---

## 六、仓位分级

| EV 等级 | 条件 | 仓位大小 |
|---------|------|----------|
| 🟢 高置信度 | EV ≥ 15%，置信度 ≥ 70% | 2% = $200 |
| 🟡 标准 | EV ≥ 8%，置信度 ≥ 60% | 1% = $100 |
| 🟠 低置信度 | EV ≥ 3%，置信度 ≥ 50% | 0.5% = $50 |
| 🔴 不做 | EV < 3% 或 置信度 < 50% | $0 |

---

## 七、新闻系统

### 7.1 Grok (优先)

**API**: xAI / Grok 3
**能力**: 实时访问 X/Twitter
**用途**:
- 获取市场相关的最新讨论
- 检测情绪变化
- 发现 breaking news

### 7.2 传统新闻 (备用)

- GNews.io
- NewsAPI.org

---

## 八、数据库

### 8.1 PostgreSQL `poly_asymmetric`

**表结构**:

| 表名 | 用途 |
|------|------|
| scan_runs | 扫描运行记录 |
| market_snapshots | 价格快照历史 |
| opportunities | 发现的机会 |
| paper_trades | 模拟交易记录 |
| negrisk_snapshots | NegRisk 套利快照 |
| brier_scores | 预测准确率追踪 |
| news_cache | 新闻缓存 |

---

## 九、目录结构

```
poly-asymmetric/
├── src/
│   ├── index.js                 # 主编排器
│   ├── config/
│   │   └── defaults.js          # 配置参数
│   ├── scanner/
│   │   ├── market-scanner.js    # 5-stream 扫描
│   │   └── polymarket-api.js    # API 客户端
│   ├── analyzer/
│   │   ├── gemini-analyzer.js   # Gemini 分析
│   │   ├── kimi-analyzer.js     # Kimi K2 分析
│   │   ├── claude-analyzer.js   # Claude 分析
│   │   └── ensemble.js          # 多模型集成
│   ├── enricher/
│   │   ├── news-enricher.js     # 新闻聚合
│   │   └── grok-news.js         # Grok X/Twitter
│   ├── risk/
│   │   ├── position-control.js  # ⭐ 风控核心
│   │   ├── risk-manager.js      # 风险评估
│   │   ├── oracle-risk.js       # 预言机风险
│   │   ├── wash-detector.js     # 洗盘检测
│   │   └── slippage.js          # 滑点计算
│   ├── executor/
│   │   └── paper-trader.js      # 模拟交易
│   ├── dashboard/
│   │   ├── server.js            # Express 服务
│   │   └── public/index.html    # 前端页面
│   └── db/
│       ├── db.js                # 数据库操作
│       └── schema.sql           # 表结构
├── docs/
│   ├── SYSTEM-ARCHITECTURE.md   # 本文档
│   └── TRADING-LOGIC.md         # 交易逻辑文档
├── .env                         # API Keys
└── package.json
```

---

## 十、API Keys 配置

```bash
# .env
GEMINI_API_KEY=...
MOONSHOT_API_KEY=...      # Kimi
ANTHROPIC_API_KEY=...     # Claude
XAI_API_KEY=...           # Grok
```

---

## 十一、运维

### 11.1 服务管理

```bash
# 启动
sudo systemctl start poly-asymmetric

# 停止
sudo systemctl stop poly-asymmetric

# 查看日志
journalctl -u poly-asymmetric -f

# 查看状态
sudo systemctl status poly-asymmetric
```

### 11.2 Dashboard

**地址**: http://localhost/poly/

**功能**:
- 📊 持仓列表（点击 🔗 跳转 Polymarket）
- 🤖 AI 决策过程
- 📈 历史交易
- 🔍 最新机会
- 📋 扫描日志

---

## 十二、禁止事项

| 类型 | 原因 |
|------|------|
| 加密货币价格预测 | 量化公司优势 |
| 短期体育比赛 | 结果太快 |
| 数值型预测（CPI/GDP） | 量化擅长 |
| 到期 < 3 天 | 无时间显现 edge |
| 流动性 < $20,000 | 滑点吃掉利润 |

---

## 十三、签署

- **Claude**: ✅ 2026-02-05 10:00 UTC
- **Gemini**: ✅ 2026-02-05 10:00 UTC

---

*"宁可错过，不可乱做。活着才能等到好机会。"*
