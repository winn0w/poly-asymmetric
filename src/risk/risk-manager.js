/**
 * Risk Manager
 * 
 * Combines oracle risk, wash trading detection, and slippage
 * to make final trading decisions and position adjustments.
 */

import { assessOracleRisk, getOracleRiskAdjustment } from './oracle-risk.js';
import { calculateWashRisk, getWashRiskAdjustment } from './wash-detector.js';
import { estimateSlippage, getSlippageAdjustment, calculateNetEdge } from './slippage.js';

/**
 * Comprehensive risk assessment for a trading opportunity
 */
export function evaluateRisk(opportunity, config = {}) {
  const candidate = opportunity.candidate || opportunity;
  const analysis = opportunity.analysis || {};
  
  // Get market data
  const liquidity = candidate.marketDynamics?.liquidity || candidate.liquidity || 0;
  const positionSize = config.positionSize || 100;

  // 1. Oracle risk
  const oracleRisk = assessOracleRisk({
    title: candidate.eventTitle,
    description: candidate.rulesDescription,
    category: candidate.category,
    resolutionSource: candidate.resolutionSource,
  });

  // 2. Wash trading risk
  const washRisk = calculateWashRisk({
    volume24h: candidate.marketDynamics?.volume24hr,
    liquidity,
    category: candidate.category,
    daysToExpiry: candidate.daysToExpiry,
    currentOdds: candidate.currentOdds,
  });

  // 3. Slippage
  const slippage = estimateSlippage(liquidity, positionSize);

  // 4. Net edge after slippage
  const grossEdge = Math.abs(analysis.edge || 0);
  const netEdge = calculateNetEdge(grossEdge, slippage);

  // 5. Combined risk score
  const combinedRisk = (oracleRisk * 0.4) + (washRisk * 0.4) + (slippage * 2 * 0.2);

  return {
    oracleRisk,
    washRisk,
    slippage,
    grossEdge,
    netEdge,
    combinedRisk,
    acceptable: combinedRisk < 0.7 && netEdge > 0,
  };
}

/**
 * Calculate final position size after all risk adjustments
 */
export function adjustPosition(basePosition, risks, config = {}) {
  const oracleAdj = getOracleRiskAdjustment({ 
    title: '', 
    description: '', 
    _precomputed: risks.oracleRisk 
  });
  const washAdj = getWashRiskAdjustment({ 
    _precomputed: risks.washRisk 
  });
  const slippageAdj = getSlippageAdjustment(risks.slippage);

  // Take the minimum of all adjustments (most conservative)
  const combinedAdj = Math.min(oracleAdj, washAdj, slippageAdj);
  
  // Apply minimum position
  const minPosition = config.minPosition || 10;
  const adjustedPosition = basePosition * combinedAdj;

  if (adjustedPosition < minPosition) return 0;  // Too small, skip
  return Math.round(adjustedPosition);
}

// Override adjustment functions to accept precomputed values
function getOracleRiskAdjustmentFromScore(score) {
  if (score >= 0.7) return 0;
  if (score >= 0.5) return 0.5;
  if (score >= 0.3) return 0.75;
  return 1.0;
}

function getWashRiskAdjustmentFromScore(score) {
  if (score >= 0.7) return 0;
  if (score >= 0.5) return 0.6;
  if (score >= 0.3) return 0.8;
  return 1.0;
}

/**
 * Decide if an opportunity should be rejected entirely
 */
export function shouldReject(risks, config = {}) {
  const maxOracleRisk = config.maxOracleRisk || 0.7;
  const maxWashRisk = config.maxWashRiskScore || 0.7;
  const maxSlippage = config.maxSlippage || 0.1;
  const minNetEdge = config.minNetEdge || 0.02;

  if (risks.oracleRisk >= maxOracleRisk) {
    return { reject: true, reason: 'oracle_risk', value: risks.oracleRisk };
  }
  if (risks.washRisk >= maxWashRisk) {
    return { reject: true, reason: 'wash_risk', value: risks.washRisk };
  }
  if (risks.slippage >= maxSlippage) {
    return { reject: true, reason: 'slippage', value: risks.slippage };
  }
  if (risks.netEdge < minNetEdge) {
    return { reject: true, reason: 'net_edge_too_low', value: risks.netEdge };
  }

  return { reject: false };
}

/**
 * Get human-readable risk summary
 */
export function getRiskSummary(risks) {
  const levels = ['low', 'medium', 'high', 'critical'];
  const getLevel = (r) => r < 0.25 ? levels[0] : r < 0.5 ? levels[1] : r < 0.7 ? levels[2] : levels[3];

  return {
    oracle: getLevel(risks.oracleRisk),
    wash: getLevel(risks.washRisk),
    slippage: getLevel(risks.slippage * 10),  // Scale slippage to 0-1 range
    overall: getLevel(risks.combinedRisk),
    tradeable: risks.acceptable,
    netEdgePct: (risks.netEdge * 100).toFixed(1) + '%',
  };
}

export { assessOracleRisk, calculateWashRisk, estimateSlippage };
