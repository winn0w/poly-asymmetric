/**
 * Gemini Analyzer — AI-powered opportunity assessment
 *
 * Takes scanner candidates and uses Gemini to estimate true probabilities,
 * then calculates edge (mispricing) for trade decisions.
 *
 * Prompt format: structured JSON context → structured JSON response
 */

import { GoogleGenAI } from '@google/genai';

const SYSTEM_PROMPT = `You are an expert prediction market analyst. Analyze markets and estimate TRUE probabilities independent of market pricing.

CRITICAL RULES:
1. Return ONLY valid JSON. No markdown, no text outside JSON.
2. Your probability MUST be your independent assessment — ignore the market price.
3. Be CALIBRATED: if you lack key information, set confidence LOW (0.2-0.4).
4. NEVER output probabilities below 0.05 or above 0.95 — extreme certainty is almost always wrong.
5. If your reasoning relies on information you're unsure about (e.g., events after your training cutoff), explicitly say so and lower confidence.
6. Base rates matter: "Will X happen by date Y?" — start with the base rate of similar events.

REQUIRED OUTPUT (strict JSON):
{
  "estimatedProbability": <float 0.05-0.95>,
  "confidence": <float 0-1>,
  "reasoning": "<2-3 sentences of specific, verifiable analysis>",
  "key_factors": [
    {"factor": "<specific fact or condition>", "impact": "positive|negative", "certainty": "verified|likely|uncertain"}
  ],
  "base_rate": "<what % of similar historical events had this outcome, or 'unknown'>",
  "information_gap": "<key information you lack that would change your estimate>",
  "catalysts": ["<specific event that could move price up>", "<specific event that could move price down>"],
  "volatility_potential": "high|medium|low",
  "recommendation": "buy_yes|buy_no|pass"
}`;

export class GeminiAnalyzer {
  constructor(config) {
    // Accept either full config (with .analyzer) or just the analyzer sub-config
    this.config = config.analyzer || config;
    this.apiKey = process.env.GEMINI_API_KEY;
    if (!this.apiKey) {
      throw new Error('GEMINI_API_KEY not set');
    }
    this.ai = new GoogleGenAI({ apiKey: this.apiKey });
    this.model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  }

  /**
   * Analyze a batch of candidates
   * @param {Array} candidates - From scanner
   * @returns {Array} Analyzed results with edge calculations
   */
  async analyzeBatch(candidates) {
    const results = [];
    const maxConcurrent = this.config.maxConcurrentAnalyses || 5;
    const interval = this.config.analysisIntervalMs || 2000;

    for (let i = 0; i < candidates.length; i += maxConcurrent) {
      const batch = candidates.slice(i, i + maxConcurrent);
      const batchResults = await Promise.allSettled(
        batch.map(c => this.analyzeOne(c))
      );

      for (let j = 0; j < batchResults.length; j++) {
        if (batchResults[j].status === 'fulfilled' && batchResults[j].value) {
          results.push(batchResults[j].value);
        } else if (batchResults[j].status === 'rejected') {
          console.error(`[Gemini] Analysis failed for ${batch[j].marketId}:`, batchResults[j].reason?.message);
        }
      }

      if (i + maxConcurrent < candidates.length) {
        await sleep(interval);
      }
    }

    return results;
  }

  /**
   * Analyze a single candidate using the structured JSON prompt format
   */
  async analyzeOne(candidate) {
    const daysToExpiry = candidate.endDate
      ? Math.max(0, Math.round((new Date(candidate.endDate).getTime() - Date.now()) / 86400000))
      : null;

    // Build the structured JSON context Gemini expects
    const marketContext = {
      marketId: candidate.marketId,
      eventTitle: `${candidate.category} / ${candidate.eventTitle}`,
      marketQuestion: candidate.marketQuestion,
      rulesDescription: (candidate.rulesDescription || '').slice(0, 2000),
      marketContext: {
        currentOdds: candidate.currentOdds,
        marketDynamics: {
          volume24hr_usd: candidate.marketDynamics.volume24hr,
          totalVolume_usd: candidate.marketDynamics.totalVolume,
          liquidity_usd: candidate.marketDynamics.liquidity,
          daysToExpiry,
        },
        scannerScore: candidate.opportunityScore,
        scannerReason: candidate.signals.map(s => s.description).join('; '),
      },
    };

    const prompt = `${SYSTEM_PROMPT}\n\nAnalyze this market:\n${JSON.stringify(marketContext, null, 2)}`;

    try {
      const response = await this.ai.models.generateContent({
        model: this.model,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          temperature: 0.3,
          maxOutputTokens: 500,
          responseMimeType: 'application/json',
        },
      });

      const text = response.text?.trim();
      if (!text) return null;

      let analysis;
      try {
        analysis = JSON.parse(text);
      } catch {
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) analysis = JSON.parse(jsonMatch[0]);
        else {
          console.error(`[Gemini] Invalid JSON from ${candidate.marketId}`);
          return null;
        }
      }

      if (typeof analysis.estimatedProbability !== 'number') {
        console.warn(`[Gemini] Missing estimatedProbability for ${candidate.marketId}`);
        return null;
      }

      // Probability compression — clamp Gemini's output to avoid extreme confidence
      const clampMin = this.config.probClampMin ?? 0.05;
      const clampMax = this.config.probClampMax ?? 0.95;
      const rawProb = analysis.estimatedProbability;
      analysis.estimatedProbability = Math.max(clampMin, Math.min(clampMax, rawProb));
      if (rawProb !== analysis.estimatedProbability) {
        console.log(`[Gemini] Clamped probability: ${(rawProb*100).toFixed(1)}% → ${(analysis.estimatedProbability*100).toFixed(1)}%`);
      }

      // Calculate edge: geminiProb - marketYesPrice
      const yesPrice = candidate.currentOdds?.yes
        ?? candidate.currentOdds?.[Object.keys(candidate.currentOdds)[0]]
        ?? 0;
      const edge = analysis.estimatedProbability - yesPrice;
      analysis.edge = Math.round(edge * 10000) / 10000;
      analysis.absEdge = Math.abs(edge);

      // Determine tradeability from edge + confidence thresholds
      const meetsEdge = analysis.absEdge >= this.config.minEdge;
      const meetsConf = (analysis.confidence || 0) >= this.config.minConfidence;

      if (meetsEdge && meetsConf && analysis.recommendation !== 'pass') {
        analysis.recommendation = edge > 0 ? 'buy_yes' : 'buy_no';
      } else {
        analysis.recommendation = 'pass';
      }

      const tradeable = analysis.recommendation !== 'pass';

      if (tradeable) {
        console.log(`[Gemini] ✅ ${candidate.marketQuestion.substring(0, 60)}`);
        console.log(`  Market: ${(yesPrice * 100).toFixed(1)}¢ → Gemini: ${(analysis.estimatedProbability * 100).toFixed(1)}% (edge: ${(analysis.absEdge * 100).toFixed(1)}%)`);
      } else {
        console.log(`[Gemini] ⏭ ${candidate.marketQuestion.substring(0, 60)}... (edge: ${(analysis.absEdge * 100).toFixed(1)}%)`);
      }

      return { candidate, analysis, daysToExpiry, tradeable };
    } catch (err) {
      console.error(`[Gemini] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
