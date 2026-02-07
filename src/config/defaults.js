/**
 * Poly Asymmetric v3 — Configuration
 * All thresholds are configurable via environment variables.
 */
export const CONFIG = {
  // === Market Scanner ===
  scanner: {
    // Scan interval (ms)
    fullScanIntervalMs: 5 * 60 * 1000,      // 5 min: full event scan
    watchedUpdateIntervalMs: 60 * 1000,     // 1 min: update watched markets

    // Event-level filters
    minEventVolume: 1_000_000,              // $1M minimum event total volume
    minEventVolume24h: 50_000,              // $50k minimum 24h event volume

    // Market-level filters
    minMarketVolume24h: 10_000,             // $10k min 24h volume per market
    minLiquidity: 20_000,                   // $20k min liquidity (hard filter)

    // Expiry filter
    minDaysToExpiry: 3,                     // Ignore markets expiring within 3 days
    maxDaysToExpiry: 365,                   // Ignore markets expiring beyond 1 year

    // Extreme pricing detection
    extremeLowPrice: 0.15,                  // < 15¢ = extreme low ceiling
    extremeHighPrice: 0.85,                 // > 85¢ = extreme high (black swan)

    // Black swan detection
    blackSwanMinYesPrice: 0.85,             // YES ≥ 85¢ → evaluate buying NO
    blackSwanMaxNoPrice: 0.20,              // NO ≤ 20¢ → affordable entry

    // Multi-outcome event analysis
    multiOutcomeMinMarkets: 3,              // ≥3 sub-markets = multi-outcome
    multiOutcomeMaxAnalyze: 15,             // Analyze up to 15 sub-markets

    // Skip numerical predictions (quant-friendly markets)
    skipNumericalPredictions: true,

    // Wash trading risk threshold (0-1)
    maxWashRiskScore: 0.6,                  // Skip markets with wash risk > 0.6

    // NegRisk arbitrage
    negRiskMinOverround: 0.025,             // 2.5% minimum arbitrage profit after fees
    negRiskMinDepth: 500,                   // $500 minimum orderbook depth
    negRiskMinLegLiquidity: 100,            // $100 min liquidity per leg
    negRiskMaxLegs: 40,                     // Max outcomes in NegRisk arb (NHL has 32 teams)

    // Short Low per-category base rates
    shortLowBaseRates: {
      politics: 0.003,
      geopolitics: 0.002,
      economics: 0.003,
      tech: 0.005,
      entertainment: 0.008,
      crypto: 0.010,
      sports: 0.010,
      social: 0.008,
      other: 0.004,
    },

    // Category score weights (updated for v3)
    categoryWeights: {
      geopolitics: 2.0,
      economics: 2.0,
      politics: 2.0,
      tech: 1.5,
      entertainment: 1.5,    // LLM advantage largest here
      crypto: 0.8,           // 15min markets have 3.15% taker fee
      other: 1.0,
      sports: 0.3,           // 45% wash trading rate
      social: 0.3,           // High manipulation
    },

    // API
    polymarketGammaBaseUrl: 'https://gamma-api.polymarket.com',
    polymarketClobWsUrl: 'wss://ws-subscriptions-clob.polymarket.com',
    maxEventsPerScan: 200,
    maxMarketsPerEvent: 50,
  },

  // === Multi-Model Analyzer ===
  analyzer: {
    // Stream-specific edge thresholds
    minEdgeBlackSwan: 0.12,                 // 12% (lowered from 20% with multi-model)
    minEdgeMultiOutcome: 0.06,              // 6% (lowered from 8%)
    minEdgeShortLow: 0.03,                  // 3% overpricing to short
    minEdgeBreakout: 0.15,                  // 15% for news-driven breakout

    // Confidence thresholds
    minConfidence: 0.50,                    // 50% (lowered from 65% with multi-model)
    minConfidenceForClaude: 0.10,           // Gemini edge >= 10% escalates to Claude/Kimi

    // Probability compression (wider range with multi-model)
    probClampMin: 0.03,                     // 3% floor
    probClampMax: 0.97,                     // 97% ceiling

    // Overconfidence shrinkage factors
    geminiShrinkage: 0.35,                  // Gemini shrink toward 50%
    claudeShrinkage: 0.25,                  // Claude more calibrated
    kimiShrinkage: 0.30,                    // Kimi in between

    // Ensemble weights
    geminiWeight: 0.30,
    claudeWeight: 0.35,
    kimiWeight: 0.35,

    // Oracle risk threshold
    maxOracleRisk: 0.7,                     // Skip events with oracle risk > 0.7

    // Rate limiting
    maxConcurrentGemini: 4,
    maxConcurrentClaude: 1,
    maxConcurrentKimi: 2,
    analysisIntervalMs: 1500,               // 1.5s between batches
  },

  // === News Enricher ===
  news: {
    enabled: true,
    provider: 'gnews',                      // 'gnews' (free) or 'newsapi' (paid)
    maxArticles: 5,                         // Max articles per event
    hoursLookback: 48,                      // Look back 48 hours
    summarizeWithGemini: true,              // Use Gemini Flash for summaries
  },

  // === Trade Execution ===
  executor: {
    // Paper trading capital
    paperCapital: 10000,                    // $10,000 paper trading capital

    // Position sizing by stream
    maxPositionArbPct: 0.05,                // 5% of capital — NegRisk arbitrage (no prediction risk)
    maxPositionPredictPct: 0.03,            // 3% of capital — Prediction-based trades

    // Portfolio limits
    maxTotalExposurePct: 0.50,              // 50% of capital
    maxCategoryExposurePct: 0.15,           // 15% of capital per category
    maxOpenPositions: 20,                   // 20 max (was 25)
    maxEventPositions: 3,                   // Max 3 positions per event
    maxEventExposurePct: 0.05,              // 5% of capital per event

    // Minimum position size
    minPositionSizePct: 0.0025,             // 0.25% of capital min (below this, skip the trade)

    // Slippage
    maxSlippage: 0.05,                      // 5% max acceptable slippage

    // Stream-specific exit rules
    exits: {
      blackSwan: {
        takeProfit: 2.0,                    // 2x (down from 3x - more realistic)
        stopLoss: 0.4,                      // -60%
        maxDays: 21,                        // 21 days (down from 30)
      },
      multiOutcome: {
        takeProfit: 2.5,
        stopLoss: 0.5,
        maxDays: 30,
      },
      shortLow: {
        stopTrigger: 0.25,                  // Exit if YES rises to 25¢
        maxDays: null,                      // Hold to expiry
      },
      breakout: {
        takeProfit: 3.0,
        stopLoss: 0.3,                      // Tight stop - news should move fast
        maxDays: 14,                        // Short horizon
      },
    },

    // Mode
    paperTrading: true,
  },

  // === Database ===
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,  // Required from .env, no default
    database: process.env.DB_DATABASE || 'poly_asymmetric',
  },
};

/**
 * Load config with environment variable overrides
 */
export function loadConfig(overrides = {}) {
  const config = structuredClone(CONFIG);

  // Validate required env vars
  if (!config.db.password) {
    throw new Error('DB_PASSWORD environment variable is required. Set it in .env file.');
  }

  // Env overrides
  if (process.env.MIN_EVENT_VOLUME) config.scanner.minEventVolume = Number(process.env.MIN_EVENT_VOLUME);
  if (process.env.MIN_LIQUIDITY) config.scanner.minLiquidity = Number(process.env.MIN_LIQUIDITY);
  if (process.env.PAPER_TRADING) config.executor.paperTrading = process.env.PAPER_TRADING !== 'false';
  if (process.env.NEWS_PROVIDER) config.news.provider = process.env.NEWS_PROVIDER;
  if (process.env.NEWS_ENABLED) config.news.enabled = process.env.NEWS_ENABLED === 'true';

  return deepMerge(config, overrides);
}

function deepMerge(target, source) {
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      target[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}
