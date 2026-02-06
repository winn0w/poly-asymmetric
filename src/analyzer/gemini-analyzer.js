/**
 * Gemini Analyzer v3 — AI-powered opportunity assessment
 *
 * Enhanced with:
 * - News injection into prompts
 * - Oracle ambiguity scoring
 * - Overconfidence awareness in prompts
 * - Stream-specific analysis modes
 */

import { GoogleGenAI } from '@google/genai';

// ===== PROMPTS =====

const STANDARD_PROMPT = `You are an expert prediction market analyst. Analyze markets and estimate TRUE probabilities independent of market pricing.

CRITICAL RULES:
1. Return ONLY valid JSON. No markdown, no text outside JSON.
2. Your probability MUST be your independent assessment — ignore the market price.
3. Be CALIBRATED: if you lack key information, set confidence LOW (0.2-0.4).
4. NEVER output probabilities below 0.05 or above 0.95 — extreme certainty is almost always wrong.
5. WARNING: Your probability estimates are typically 20-40% overconfident. Adjust accordingly.
6. Base rates matter: "Will X happen by date Y?" — start with the base rate of similar events.
7. If your reasoning relies on uncertain information, explicitly say so and lower confidence.

REQUIRED OUTPUT (strict JSON):
{
  "estimatedProbability": <float 0.05-0.95>,
  "confidence": <float 0-1>,
  "reasoning": "<2-3 sentences of specific, verifiable analysis>",
  "key_factors": [{"factor": "<specific fact>", "impact": "positive|negative", "certainty": "verified|likely|uncertain"}],
  "base_rate": "<what % of similar historical events had this outcome, or 'unknown'>",
  "information_gap": "<key information you lack that would change your estimate>",
  "catalysts": ["<specific event that could move price up>", "<event that could move price down>"],
  "volatility_potential": "high|medium|low",
  "oracle_ambiguity_score": <float 0-1, how likely is resolution dispute?>,
  "key_variables": ["<variable that could change outcome>"],
  "recommendation": "buy_yes|buy_no|pass"
}`;

const BLACK_SWAN_PROMPT = `You are a contrarian analyst specializing in detecting hidden risks in "certainty" markets. Your job is to stress-test market consensus.

The market prices this event as highly likely (>85% YES). Your task: play Devil's Advocate.

CRITICAL RULES:
1. Return ONLY valid JSON.
2. DO NOT accept the market consensus at face value.
3. Construct the MOST PLAUSIBLE reversal scenario — what specific chain of events would cause NO to win?
4. Rate how plausible that reversal scenario actually is.
5. WARNING: Your plausibility estimates are typically 20-40% overconfident. Self-correct.
6. Consider: political shifts, black swan events, legal challenges, public opinion swings, procedural obstacles, timing issues.
7. Events with long time horizons have MORE variables — don't underestimate what can change.

REQUIRED OUTPUT (strict JSON):
{
  "reversal_scenario": "<detailed 3-5 sentence scenario of how NO wins>",
  "reversal_plausibility": <float 0-1, how plausible is this reversal?>,
  "key_vulnerabilities": [{"vulnerability": "<specific weakness in YES thesis>", "severity": "critical|high|medium|low", "likelihood": "likely|possible|unlikely"}],
  "historical_precedent": "<has a similar 'certain' event ever reversed? example if yes>",
  "time_factor": "<does the remaining time allow for enough variables to matter?>",
  "catalysts_for_reversal": ["<specific event that could trigger NO>"],
  "confidence_in_assessment": <float 0-1>,
  "oracle_ambiguity_score": <float 0-1, how likely is resolution dispute?>,
  "recommendation": "buy_no|pass",
  "reasoning": "<2-3 sentences on whether the NO side offers asymmetric value>"
}`;

const MULTI_OUTCOME_PROMPT = `You are an expert prediction market analyst evaluating a multi-outcome event with multiple possible answers.

Your task: independently estimate the probability distribution across ALL outcomes, then identify where the market is most wrong.

CRITICAL RULES:
1. Return ONLY valid JSON.
2. Your probabilities across all outcomes should roughly sum to 100% (±5% tolerance).
3. Focus on NEGLECTED or UNDERPRICED outcomes — the market often ignores low-probability-but-plausible answers.
4. WARNING: Your probability estimates are typically 20-40% overconfident. Adjust toward 50%.
5. For each outcome, consider: Is there a realistic scenario where this wins? What would need to happen?
6. The biggest edge is often in outcomes the crowd has written off.

REQUIRED OUTPUT (strict JSON):
{
  "distribution": [
    {
      "outcome": "<outcome name/question>",
      "marketId": "<market id>",
      "marketPrice": <current market price>,
      "estimatedProbability": <your independent estimate>,
      "edge": <your estimate minus market price>,
      "reasoning": "<1-2 sentences why this is over/underpriced>"
    }
  ],
  "most_mispriced": "<which outcome has the biggest edge>",
  "neglected_opportunities": ["<outcomes the market is undervaluing>"],
  "event_volatility": "high|medium|low",
  "key_uncertainties": ["<what could change the distribution dramatically>"],
  "confidence": <float 0-1>,
  "recommendation": "buy_yes|buy_no|pass",
  "recommended_market_id": "<market id of the best opportunity>",
  "recommended_outcome": "<outcome name>",
  "reasoning": "<2-3 sentences overall assessment>"
}`;

const SHORT_LOW_PROMPT = `You are an analyst evaluating whether a low-priced prediction market contract is overpriced by retail "lottery ticket" buyers.

Research shows contracts priced below 10¢ are systematically overpriced due to Favorite-Longshot Bias — buyers treat them as cheap lottery tickets. The correct strategy is often to SELL these (buy NO).

Your task: Determine if this low-priced YES contract has any legitimate catalyst that could make it win. If not, it's likely overpriced.

CRITICAL RULES:
1. Return ONLY valid JSON.
2. Look for ABSENCE of catalysts, not presence.
3. If there's no news, no momentum, no fundamental reason for this to happen — it's probably overpriced.
4. Historical base rate for sub-10¢ contracts resolving YES is only ~0.4% (not 10%).

REQUIRED OUTPUT (strict JSON):
{
  "has_catalyst": <boolean>,
  "catalyst_description": "<describe any legitimate catalyst, or 'none found'>",
  "base_rate_estimate": <float, historical frequency of similar events>,
  "implied_overpricing": <float, market_price minus base_rate>,
  "confidence": <float 0-1>,
  "recommendation": "short|pass",
  "reasoning": "<2-3 sentences on whether to sell this contract>"
}`;

export class GeminiAnalyzer {
  constructor(config) {
    this.config = config.analyzer || config;
    this.apiKey = process.env.GEMINI_API_KEY;
    if (!this.apiKey) {
      throw new Error('GEMINI_API_KEY not set');
    }
    this.ai = new GoogleGenAI({ apiKey: this.apiKey });
    this.model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  }

  // ===== Standard Analysis =====

  async analyzeBatch(candidates, newsSummaries = {}) {
    const results = [];
    const maxConcurrent = this.config.maxConcurrentGemini || 4;
    const interval = this.config.analysisIntervalMs || 1500;

    for (let i = 0; i < candidates.length; i += maxConcurrent) {
      const batch = candidates.slice(i, i + maxConcurrent);
      const batchResults = await Promise.allSettled(
        batch.map(c => this.analyzeOne(c, newsSummaries[c.marketId] || newsSummaries[c.eventId]))
      );
      for (let j = 0; j < batchResults.length; j++) {
        if (batchResults[j].status === 'fulfilled' && batchResults[j].value) {
          results.push(batchResults[j].value);
        }
      }
      if (i + maxConcurrent < candidates.length) await sleep(interval);
    }
    return results;
  }

  async analyzeOne(candidate, newsSummary = null) {
    const daysToExpiry = candidate.endDate
      ? Math.max(0, Math.round((new Date(candidate.endDate).getTime() - Date.now()) / 86400000))
      : null;

    const marketContext = {
      marketId: candidate.marketId,
      eventTitle: `${candidate.category} / ${candidate.eventTitle}`,
      marketQuestion: candidate.marketQuestion,
      rulesDescription: (candidate.rulesDescription || '').slice(0, 1500),
      marketContext: {
        currentOdds: candidate.currentOdds,
        volume24hr_usd: candidate.marketDynamics?.volume24hr,
        liquidity_usd: candidate.marketDynamics?.liquidity,
        daysToExpiry,
      },
      scannerScore: candidate.opportunityScore,
    };

    let prompt = '';
    if (newsSummary) {
      prompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n`;
    }
    prompt += `${STANDARD_PROMPT}\n\nAnalyze this market:\n${JSON.stringify(marketContext, null, 2)}`;

    try {
      const analysis = await this._callGemini(prompt);
      if (!analysis || typeof analysis.estimatedProbability !== 'number') return null;

      // Clamp probability
      const clampMin = this.config.probClampMin ?? 0.05;
      const clampMax = this.config.probClampMax ?? 0.95;
      analysis.estimatedProbability = Math.max(clampMin, Math.min(clampMax, analysis.estimatedProbability));

      // Calculate edge
      const yesPrice = candidate.currentOdds?.yes
        ?? candidate.currentOdds?.[Object.keys(candidate.currentOdds)[0]] ?? 0;
      analysis.edge = analysis.estimatedProbability - yesPrice;
      analysis.absEdge = Math.abs(analysis.edge);

      // Determine recommendation
      const meetsEdge = analysis.absEdge >= (this.config.minEdgeBlackSwan ?? 0.12);
      const meetsConf = (analysis.confidence || 0) >= (this.config.minConfidence ?? 0.50);

      if (meetsEdge && meetsConf && analysis.recommendation !== 'pass') {
        analysis.recommendation = analysis.edge > 0 ? 'buy_yes' : 'buy_no';
      } else {
        analysis.recommendation = 'pass';
      }

      const tradeable = analysis.recommendation !== 'pass';
      console.log(`[Gemini] ${tradeable ? '✅' : '⏭'} ${candidate.marketQuestion?.substring(0, 55)} (edge: ${(analysis.absEdge * 100).toFixed(1)}%)`);

      return { candidate, analysis, daysToExpiry, tradeable, model: 'gemini-flash' };
    } catch (err) {
      console.error(`[Gemini] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }

  // ===== Black Swan Analysis =====

  async analyzeBlackSwanBatch(blackSwans, newsSummaries = {}) {
    const results = [];
    const maxConcurrent = this.config.maxConcurrentGemini || 4;
    const interval = this.config.analysisIntervalMs || 1500;

    for (let i = 0; i < blackSwans.length; i += maxConcurrent) {
      const batch = blackSwans.slice(i, i + maxConcurrent);
      const batchResults = await Promise.allSettled(
        batch.map(c => this.analyzeBlackSwan(c, newsSummaries[c.marketId] || newsSummaries[c.eventId]))
      );
      for (let j = 0; j < batchResults.length; j++) {
        if (batchResults[j].status === 'fulfilled' && batchResults[j].value) {
          results.push(batchResults[j].value);
        }
      }
      if (i + maxConcurrent < blackSwans.length) await sleep(interval);
    }
    return results;
  }

  async analyzeBlackSwan(candidate, newsSummary = null) {
    const yesPrice = candidate.currentOdds?.yes
      ?? candidate.currentOdds?.[Object.keys(candidate.currentOdds)[0]] ?? 0;
    const noPrice = candidate.currentOdds?.no
      ?? candidate.currentOdds?.[Object.keys(candidate.currentOdds)[1]] ?? 0;

    const context = {
      marketId: candidate.marketId,
      eventTitle: candidate.eventTitle,
      marketQuestion: candidate.marketQuestion,
      rulesDescription: (candidate.rulesDescription || '').slice(0, 1500),
      currentPricing: {
        yes: `${(yesPrice * 100).toFixed(1)}¢ (market says ${(yesPrice * 100).toFixed(0)}% likely)`,
        no: `${(noPrice * 100).toFixed(1)}¢ (potential ${Math.round(1/noPrice)}x return)`,
      },
      daysToExpiry: candidate.daysToExpiry,
      category: candidate.category,
    };

    let prompt = '';
    if (newsSummary) {
      prompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n`;
    }
    prompt += `${BLACK_SWAN_PROMPT}\n\nStress-test this market:\n${JSON.stringify(context, null, 2)}`;

    try {
      const analysis = await this._callGemini(prompt);
      if (!analysis || typeof analysis.reversal_plausibility !== 'number') return null;

      const minPlausibility = this.config.minEdgeBlackSwan ?? 0.12;
      const tradeable = analysis.reversal_plausibility >= minPlausibility
        && analysis.recommendation === 'buy_no';

      if (tradeable) {
        analysis.edge = analysis.reversal_plausibility - noPrice;
        analysis.absEdge = Math.abs(analysis.edge);
        analysis.confidence = analysis.confidence_in_assessment;
      }

      const label = tradeable ? '🦢' : '⏭';
      console.log(`[Gemini:BS] ${label} ${candidate.marketQuestion?.substring(0, 50)} | plausibility: ${(analysis.reversal_plausibility * 100).toFixed(0)}%`);

      return { candidate, analysis, tradeable, model: 'gemini-flash', analysisType: 'black_swan' };
    } catch (err) {
      console.error(`[Gemini:BS] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }

  // ===== Multi-Outcome Analysis =====

  async analyzeEventBundle(bundle, newsSummary = null) {
    const context = {
      eventTitle: bundle.eventTitle,
      category: bundle.category,
      totalMarkets: bundle.marketCount,
      daysToExpiry: bundle.daysToExpiry,
      subMarkets: bundle.subMarkets.map(m => ({
        marketId: m.marketId,
        question: m.question,
        yesPrice: m.yesPrice,
        volume24h: m.volume24h,
      })),
    };

    let prompt = '';
    if (newsSummary) {
      prompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n`;
    }
    prompt += `${MULTI_OUTCOME_PROMPT}\n\nAnalyze this multi-outcome event:\n${JSON.stringify(context, null, 2)}`;

    try {
      const analysis = await this._callGemini(prompt, 8192);
      if (!analysis || !analysis.distribution) return null;

      // Find most mispriced
      let bestOpp = null;
      let maxEdge = 0;
      for (const dist of analysis.distribution) {
        const absEdge = Math.abs(dist.edge || 0);
        if (absEdge > maxEdge) {
          maxEdge = absEdge;
          bestOpp = dist;
        }
      }

      const minDivergence = this.config.minEdgeMultiOutcome ?? 0.06;
      const tradeable = bestOpp && maxEdge >= minDivergence && analysis.recommendation !== 'pass';

      console.log(`[Gemini:MO] ${tradeable ? '🎯' : '⏭'} ${bundle.eventTitle.substring(0, 45)} | ${bundle.marketCount} mkts | edge: ${(maxEdge * 100).toFixed(1)}%`);

      if (tradeable && bestOpp) {
        analysis.edge = bestOpp.edge;
        analysis.absEdge = Math.abs(bestOpp.edge);
        const targetMarket = bundle.subMarkets.find(m => m.marketId === bestOpp.marketId);
        if (targetMarket) analysis.targetMarket = targetMarket;
      }

      return { bundle, analysis, tradeable, model: 'gemini-flash', analysisType: 'multi_outcome', bestOpp };
    } catch (err) {
      console.error(`[Gemini:MO] Error for event ${bundle.eventTitle}:`, err.message);
      return null;
    }
  }

  // ===== Short Low (Stream 3) Analysis =====

  async analyzeShortLow(candidate, newsSummary = null) {
    const context = {
      marketId: candidate.marketId,
      eventTitle: candidate.eventTitle,
      marketQuestion: candidate.marketQuestion,
      yesPrice: candidate.currentOdds?.yes ?? 0,
      daysToExpiry: candidate.daysToExpiry,
      category: candidate.category,
    };

    let prompt = '';
    if (newsSummary) {
      prompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n`;
    }
    prompt += `${SHORT_LOW_PROMPT}\n\nEvaluate this low-priced contract:\n${JSON.stringify(context, null, 2)}`;

    try {
      const analysis = await this._callGemini(prompt);
      if (!analysis) return null;

      const minOverpricing = this.config.minEdgeShortLow ?? 0.03;
      const tradeable = !analysis.has_catalyst 
        && (analysis.implied_overpricing || 0) >= minOverpricing
        && analysis.recommendation === 'short';

      if (tradeable) {
        analysis.edge = analysis.implied_overpricing;
        analysis.absEdge = Math.abs(analysis.implied_overpricing || 0);
      }

      console.log(`[Gemini:SL] ${tradeable ? '💰' : '⏭'} ${candidate.marketQuestion?.substring(0, 50)} | overpricing: ${((analysis.implied_overpricing || 0) * 100).toFixed(1)}%`);

      return { candidate, analysis, tradeable, model: 'gemini-flash', analysisType: 'short_low' };
    } catch (err) {
      console.error(`[Gemini:SL] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }

  // ===== Gemini API Call =====

  async _callGemini(prompt, maxTokens = 4096) {
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const response = await this.ai.models.generateContent({
          model: this.model,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            temperature: 0.3,
            maxOutputTokens: maxTokens,
            responseMimeType: 'application/json',
          },
        });

        const text = response.text?.trim();
        if (!text) return null;

        try {
          return JSON.parse(text);
        } catch {
          const stripped = text.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
          try { return JSON.parse(stripped); } catch (e) { /* fallback 1 failed */ }
          const jsonMatch = stripped.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            try { return JSON.parse(jsonMatch[0]); } catch (e) { /* fallback 2 failed */ }
          }
        }
        console.error(`[Gemini] Invalid JSON (attempt ${attempt}): ${text.slice(0, 200)}`);
        // JSON parse failure: retry with fresh call
        if (attempt < maxRetries) {
          await sleep(1000 * Math.pow(2, attempt - 1)); // 1s, 2s backoff
          continue;
        }
        return null;
      } catch (err) {
        console.error(`[Gemini] API error (attempt ${attempt}/${maxRetries}):`, err.message);
        if (attempt < maxRetries) {
          const backoff = 1000 * Math.pow(2, attempt - 1); // 1s, 2s
          await sleep(backoff);
        } else {
          throw err; // Let caller handle final failure
        }
      }
    }
    return null;
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
