#!/usr/bin/env node
/**
 * Standalone scanner runner — test the market scanner
 * Usage: node src/scanner/run.js
 */

import { MarketScanner } from './market-scanner.js';
import { loadConfig } from '../config/defaults.js';

const config = loadConfig();
const scanner = new MarketScanner(config);

console.log('=== Poly Asymmetric — Market Scanner ===');
console.log(`Config: minEventVol=$${(config.scanner.minEventVolume / 1e6).toFixed(1)}M, minLiquidity=$${(config.scanner.minLiquidity / 1e3).toFixed(0)}k, extremeLow=${config.scanner.extremeLowPrice}`);
console.log();

try {
  const candidates = await scanner.scan();

  if (candidates.length === 0) {
    console.log('No opportunities found. Try adjusting thresholds.');
  } else {
    console.log(`\n=== Top ${Math.min(candidates.length, 20)} Opportunities ===\n`);

    for (const c of candidates.slice(0, 20)) {
      console.log(`[Score: ${c.opportunityScore}] ${c.eventTitle}`);
      console.log(`  Q: ${c.marketQuestion}`);
      console.log(`  Odds: ${Object.entries(c.currentOdds).map(([k, v]) => `${k}=${(v * 100).toFixed(2)}¢`).join(', ')}`);
      console.log(`  24h Vol: $${c.marketDynamics.volume24hr.toLocaleString()} | Liq: $${c.marketDynamics.liquidity.toLocaleString()}`);
      console.log(`  Signals: ${c.signals.map(s => s.type).join(', ')}`);
      for (const s of c.signals) {
        console.log(`    → ${s.description}`);
      }
      console.log();
    }

    console.log(`Total candidates: ${candidates.length}`);
  }
} catch (err) {
  console.error('Scanner error:', err);
  process.exit(1);
}
