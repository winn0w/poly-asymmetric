/**
 * Default configuration — all thresholds are configurable.
 * Override via environment variables or config file.
 */
export const CONFIG = {
  // === Market Scanner ===
  scanner: {
    // Scan interval (ms)
    fullScanIntervalMs: 5 * 60 * 1000,      // 5 min: full event scan
    watchedUpdateIntervalMs: 60 * 1000,       // 1 min: update watched markets

    // Event-level filters
    minEventVolume: 1_000_000,                // $1M minimum event total volume
    minEventVolume24h: 50_000,                // $50k minimum 24h event volume (active)

    // Market-level filters
    minMarketVolume24h: 10_000,               // $10k min 24h volume per market
    minLiquidity: 20_000,                     // $20k min liquidity (hard filter)

    // Expiry filter
    minDaysToExpiry: 3,                       // Ignore markets expiring within 3 days

    // Extreme pricing detection (absolute)
    extremeLowPrice: 0.15,                    // < 15¢ = extreme low ceiling
    extremeHighPrice: 0.95,                   // > 95¢ = extreme high

    // Sweet spot for asymmetric plays
    minPriceForOpportunity: 0.005,            // 0.5¢ floor — below this no liquidity
    maxPriceForExtremeLow: 0.15,              // 15¢ ceiling — above this not "extreme" enough

    // Price disruption detection (relative)
    priceVelocityThreshold24h: 0.05,          // 5% price change in 24h = disruption
    priceVelocityThreshold1h: 0.03,           // 3% price change in 1h = fast move
    priceAccelerationThreshold: 0.02,         // acceleration (change in velocity)

    // Category score weights (news-driven > stable outcomes)
    categoryWeights: {
      geopolitics: 2.0,
      economics: 2.0,
      politics: 2.0,
      tech: 1.5,
      crypto: 1.0,
      other: 1.0,
      sports: 0.5,
      social: 0.5,
    },

    // API
    polymarketGammaBaseUrl: 'https://gamma-api.polymarket.com',
    maxEventsPerScan: 200,
    maxMarketsPerEvent: 50,
  },

  // === Gemini Analyzer ===
  analyzer: {
    // Minimum edge to flag as opportunity (raised from 10% — don't trust small edges)
    minEdge: 0.20,                            // 20% edge minimum
    // Confidence threshold
    minConfidence: 0.65,                      // 65% confidence from Gemini
    // Probability compression (tanh-style clamp)
    // Gemini should never output extreme probabilities — clamp to this range
    probClampMin: 0.05,                       // floor: never below 5%
    probClampMax: 0.95,                       // ceiling: never above 95%
    // Max concurrent analyses
    maxConcurrentAnalyses: 5,
    // Rate limiting
    analysisIntervalMs: 2000,                 // 2s between API calls
  },

  // === Trade Execution ===
  executor: {
    // Position sizing
    maxPositionPerMarket: 100,                // $100 max per market
    maxTotalExposure: 1000,                   // $1000 total portfolio
    maxPositionsOpen: 10,                     // max simultaneous positions

    // Exit rules
    takeProfitMultiple: 3.0,                  // 3x entry price = take profit
    stopLossPercent: 0.50,                    // 50% loss = stop
    maxHoldingDays: 30,                       // force exit after 30 days

    // Mode
    paperTrading: true,                       // start in simulation mode
  },

  // === Database ===
  db: {
    host: 'localhost',
    port: 5432,
    user: 'postgres',
    password: 'postgres',
    database: 'poly_asymmetric',
  },
};

/**
 * Load config with environment variable overrides
 */
export function loadConfig(overrides = {}) {
  const config = structuredClone(CONFIG);

  // Env overrides
  if (process.env.MIN_EVENT_VOLUME) config.scanner.minEventVolume = Number(process.env.MIN_EVENT_VOLUME);
  if (process.env.MIN_LIQUIDITY) config.scanner.minLiquidity = Number(process.env.MIN_LIQUIDITY);
  if (process.env.EXTREME_LOW_PRICE) config.scanner.extremeLowPrice = Number(process.env.EXTREME_LOW_PRICE);
  if (process.env.EXTREME_HIGH_PRICE) config.scanner.extremeHighPrice = Number(process.env.EXTREME_HIGH_PRICE);
  if (process.env.PAPER_TRADING) config.executor.paperTrading = process.env.PAPER_TRADING !== 'false';
  if (process.env.DB_HOST) config.db.host = process.env.DB_HOST;
  if (process.env.DB_DATABASE) config.db.database = process.env.DB_DATABASE;

  // Deep merge overrides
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
