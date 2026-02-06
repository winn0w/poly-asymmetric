/**
 * Multi-Model Ensemble Engine
 * 
 * Combines Gemini, Claude, and Kimi with:
 * - Overconfidence shrinkage (calibration)
 * - Weighted ensemble averaging
 * - Escalation logic (Gemini screens, others verify)
 */

import { GeminiAnalyzer } from './gemini-analyzer.js';
import { ClaudeAnalyzer } from './claude-analyzer.js';
import { KimiAnalyzer } from './kimi-analyzer.js';

/**
 * Shrink probability toward 50% to correct overconfidence
 * calibrated = raw * (1-s) + 0.5 * s
 */
function calibrate(rawProb, modelType, config) {
  const shrinkage = {
    'gemini-flash': config.geminiShrinkage ?? 0.35,
    'claude-sonnet': config.claudeShrinkage ?? 0.25,
    'kimi-k2': config.kimiShrinkage ?? 0.30,
  };
  const s = shrinkage[modelType] ?? 0.30;
  return rawProb * (1 - s) + 0.5 * s;
}

/**
 * Combine multiple model estimates into ensemble probability
 */
function ensembleProbability(results, config, streamType = null) {
  const weights = streamType ? getStreamWeights(streamType, config) : {
    'gemini-flash': config.geminiWeight ?? 0.30,
    'claude-sonnet': config.claudeWeight ?? 0.35,
    'kimi-k2': config.kimiWeight ?? 0.35,
  };

  let totalWeight = 0;
  let weightedSum = 0;
  let confidenceSum = 0;

  for (const r of results) {
    if (!r?.analysis?.estimatedProbability) continue;
    const model = r.model || 'gemini-flash';
    const w = weights[model] ?? 0.25;
    const calibrated = calibrate(r.analysis.estimatedProbability, model, config);
    
    weightedSum += calibrated * w;
    totalWeight += w;
    confidenceSum += (r.analysis.confidence || 0.5) * w;
  }

  if (totalWeight === 0) return null;

  const probability = weightedSum / totalWeight;
  const confidence = confidenceSum / totalWeight;

  // Hard clamp
  const clampMin = config.probClampMin ?? 0.03;
  const clampMax = config.probClampMax ?? 0.97;

  return {
    probability: Math.max(clampMin, Math.min(clampMax, probability)),
    confidence,
    modelsUsed: results.filter(r => r?.analysis).map(r => r.model),
  };
}

/**
 * Combine black swan reversal plausibility estimates
 */
function ensembleReversalPlausibility(results, config, streamType = null) {
  const weights = streamType ? getStreamWeights(streamType, config) : {
    'gemini-flash': config.geminiWeight ?? 0.30,
    'claude-sonnet': config.claudeWeight ?? 0.35,
    'kimi-k2': config.kimiWeight ?? 0.35,
  };

  let totalWeight = 0;
  let weightedSum = 0;
  let confidenceSum = 0;

  for (const r of results) {
    if (!r?.analysis?.reversal_plausibility) continue;
    const model = r.model || 'gemini-flash';
    const w = weights[model] ?? 0.25;
    const calibrated = calibrate(r.analysis.reversal_plausibility, model, config);
    
    weightedSum += calibrated * w;
    totalWeight += w;
    confidenceSum += (r.analysis.confidence_in_assessment || 0.5) * w;
  }

  if (totalWeight === 0) return null;

  return {
    reversalPlausibility: Math.max(0.03, Math.min(0.97, weightedSum / totalWeight)),
    confidence: confidenceSum / totalWeight,
    modelsUsed: results.filter(r => r?.analysis).map(r => r.model),
  };
}

/**
 * Decide if Gemini result should escalate to Claude/Kimi verification
 */
function shouldEscalate(geminiResult, config) {
  if (!geminiResult?.analysis) return false;
  const edge = Math.abs(geminiResult.analysis.edge || 0);
  const threshold = config.minConfidenceForClaude ?? 0.10;
  return edge >= threshold;
}

/**
 * Get model weights for a specific trading stream
 * Different streams benefit from different model strengths:
 * - Black Swan: Claude has better reasoning about tail events
 * - Breakout: Gemini has faster/fresher knowledge via grounding
 */
function getStreamWeights(streamType, config = {}) {
  // Per-stream defaults based on model strengths
  const streamDefaults = {
    black_swan: { 'gemini-flash': 0.25, 'claude-sonnet': 0.40, 'kimi-k2': 0.35 },
    breakout:   { 'gemini-flash': 0.40, 'claude-sonnet': 0.30, 'kimi-k2': 0.30 },
  };

  // Config-driven overrides take highest priority
  if (config.streamWeights?.[streamType]) {
    return config.streamWeights[streamType];
  }

  // Use stream-specific defaults if available
  if (streamDefaults[streamType]) {
    return streamDefaults[streamType];
  }

  // Fallback to base weights
  return {
    'gemini-flash': config.geminiWeight ?? 0.30,
    'claude-sonnet': config.claudeWeight ?? 0.35,
    'kimi-k2': config.kimiWeight ?? 0.35,
  };
}

export class EnsembleAnalyzer {
  constructor(config) {
    this.config = config.analyzer || config;
    this.gemini = new GeminiAnalyzer(config);
    this.claude = new ClaudeAnalyzer(config);
    this.kimi = new KimiAnalyzer(config);
  }

  /**
   * Full ensemble analysis for standard probability
   * 1. Gemini quick screen
   * 2. If edge >= threshold, verify with Claude and Kimi
   * 3. Combine with shrinkage and weights
   */
  async analyzeWithEnsemble(candidate, newsSummary = null) {
    // Stage 1: Gemini quick screen
    const geminiResult = await this.gemini.analyzeOne(candidate, newsSummary);
    if (!geminiResult?.analysis) return null;

    // Check if we should escalate
    if (!shouldEscalate(geminiResult, this.config)) {
      // Only Gemini, apply calibration
      const calibratedProb = calibrate(
        geminiResult.analysis.estimatedProbability, 
        'gemini-flash', 
        this.config
      );
      return {
        candidate,
        analysis: {
          ...geminiResult.analysis,
          estimatedProbability: calibratedProb,
          ensemble: false,
        },
        modelsUsed: ['gemini-flash'],
      };
    }

    // Stage 2: Parallel verification with Claude and Kimi
    const [claudeResult, kimiResult] = await Promise.all([
      this.claude.isEnabled() ? this.claude.analyzeOne(candidate, newsSummary) : null,
      this.kimi.isEnabled() ? this.kimi.analyzeOne(candidate, newsSummary) : null,
    ]);

    // Stage 3: Ensemble
    const results = [geminiResult, claudeResult, kimiResult].filter(Boolean);
    const ensemble = ensembleProbability(results, this.config);

    if (!ensemble) {
      // Fallback to calibrated Gemini
      const calibratedProb = calibrate(
        geminiResult.analysis.estimatedProbability, 
        'gemini-flash', 
        this.config
      );
      return {
        candidate,
        analysis: { ...geminiResult.analysis, estimatedProbability: calibratedProb, ensemble: false },
        modelsUsed: ['gemini-flash'],
      };
    }

    // Combine reasoning from all models
    const reasoning = results
      .filter(r => r?.analysis?.reasoning)
      .map(r => `[${r.model}] ${r.analysis.reasoning}`)
      .join(' | ');

    // Calculate edge with ensemble probability
    const yesPrice = candidate.currentOdds?.yes
      ?? candidate.currentOdds?.[Object.keys(candidate.currentOdds)[0]] ?? 0;
    const edge = ensemble.probability - yesPrice;

    return {
      candidate,
      analysis: {
        estimatedProbability: ensemble.probability,
        confidence: ensemble.confidence,
        edge,
        absEdge: Math.abs(edge),
        reasoning,
        ensemble: true,
        geminiProbability: geminiResult?.analysis?.estimatedProbability,
        claudeProbability: claudeResult?.analysis?.estimatedProbability,
        kimiProbability: kimiResult?.analysis?.estimatedProbability,
        recommendation: edge > (this.config.minEdgeBlackSwan ?? 0.12) ? 'buy_yes' 
          : edge < -(this.config.minEdgeBlackSwan ?? 0.12) ? 'buy_no' : 'pass',
      },
      modelsUsed: ensemble.modelsUsed,
      rawResults: { gemini: geminiResult, claude: claudeResult, kimi: kimiResult },
    };
  }

  /**
   * Full ensemble analysis for black swan (reversal detection)
   */
  async analyzeBlackSwanWithEnsemble(candidate, newsSummary = null) {
    // Stage 1: Gemini quick screen
    const geminiResult = await this.gemini.analyzeBlackSwan(candidate, newsSummary);
    if (!geminiResult?.analysis) return null;

    // Check if we should escalate
    const plausibility = geminiResult.analysis.reversal_plausibility || 0;
    if (plausibility < (this.config.minConfidenceForClaude ?? 0.10)) {
      // Low plausibility, no need to verify
      const calibratedPlausibility = calibrate(plausibility, 'gemini-flash', this.config);
      return {
        candidate,
        analysis: {
          ...geminiResult.analysis,
          reversal_plausibility: calibratedPlausibility,
          ensemble: false,
        },
        tradeable: calibratedPlausibility >= (this.config.minEdgeBlackSwan ?? 0.12),
        modelsUsed: ['gemini-flash'],
      };
    }

    // Stage 2: Parallel verification
    const [claudeResult, kimiResult] = await Promise.all([
      this.claude.isEnabled() ? this.claude.analyzeBlackSwan(candidate, newsSummary) : null,
      this.kimi.isEnabled() ? this.kimi.analyzeBlackSwan(candidate, newsSummary) : null,
    ]);

    // Stage 3: Ensemble
    const results = [geminiResult, claudeResult, kimiResult].filter(Boolean);
    const ensemble = ensembleReversalPlausibility(results, this.config);

    if (!ensemble) {
      const calibratedPlausibility = calibrate(plausibility, 'gemini-flash', this.config);
      return {
        candidate,
        analysis: { ...geminiResult.analysis, reversal_plausibility: calibratedPlausibility, ensemble: false },
        tradeable: calibratedPlausibility >= (this.config.minEdgeBlackSwan ?? 0.12),
        modelsUsed: ['gemini-flash'],
      };
    }

    // Combine scenarios and reasoning
    const scenarios = results
      .filter(r => r?.analysis?.reversal_scenario)
      .map(r => `[${r.model}] ${r.analysis.reversal_scenario}`)
      .join(' | ');

    const noPrice = candidate.currentOdds?.no ?? (1 - (candidate.currentOdds?.yes ?? 0));
    const edge = ensemble.reversalPlausibility - noPrice;

    // Majority vote: 2/3 models must recommend buy_no (was: all models)
    const buyNoVotes = results.filter(r => r?.analysis?.recommendation === 'buy_no').length;
    const totalVotes = results.filter(r => r?.analysis?.recommendation).length;
    const majorityBuyNo = totalVotes > 0 && buyNoVotes >= Math.ceil(totalVotes * 2 / 3);
    
    console.log(`[Ensemble:BS] Votes: ${buyNoVotes}/${totalVotes} buy_no | Edge: ${(edge*100).toFixed(1)}% | ${majorityBuyNo ? 'PASS' : 'FAIL'}`);

    return {
      candidate,
      analysis: {
        reversal_plausibility: ensemble.reversalPlausibility,
        confidence: ensemble.confidence,
        edge,
        absEdge: Math.abs(edge),
        reversal_scenario: scenarios,
        ensemble: true,
        geminiPlausibility: geminiResult?.analysis?.reversal_plausibility,
        claudePlausibility: claudeResult?.analysis?.reversal_plausibility,
        kimiPlausibility: kimiResult?.analysis?.reversal_plausibility,
        recommendation: majorityBuyNo && edge >= (this.config.minEdgeBlackSwan ?? 0.12) ? 'buy_no' : 'pass',
        votes: { buyNo: buyNoVotes, total: totalVotes },
      },
      tradeable: majorityBuyNo && edge >= (this.config.minEdgeBlackSwan ?? 0.12),
      modelsUsed: ensemble.modelsUsed,
      rawResults: { gemini: geminiResult, claude: claudeResult, kimi: kimiResult },
    };
  }

  /**
   * Batch analysis for multiple candidates
   */
  async analyzeBatch(candidates, newsSummaries = {}) {
    const results = [];
    for (const c of candidates) {
      const news = newsSummaries[c.marketId] || newsSummaries[c.eventId] || null;
      const result = await this.analyzeWithEnsemble(c, news);
      if (result) results.push(result);
      await sleep(this.config.analysisIntervalMs || 1500);
    }
    return results;
  }

  /**
   * Batch black swan analysis
   */
  async analyzeBlackSwanBatch(candidates, newsSummaries = {}) {
    const results = [];
    for (const c of candidates) {
      const news = newsSummaries[c.marketId] || newsSummaries[c.eventId] || null;
      const result = await this.analyzeBlackSwanWithEnsemble(c, news);
      if (result) results.push(result);
      await sleep(this.config.analysisIntervalMs || 1500);
    }
    return results;
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Export individual functions for testing
export { calibrate, ensembleProbability, ensembleReversalPlausibility, shouldEscalate, getStreamWeights };
