/**
 * Kimi Analyzer — Kimi K2 Thinking model for probability assessment
 * 
 * Uses OpenAI-compatible API with Moonshot endpoint.
 * Kimi K2 Thinking excels at mathematical reasoning (97.4% MATH-500).
 */

import OpenAI from 'openai';

const SYSTEM_PROMPT = `You are a calibrated probability estimation model for prediction market analysis.

CRITICAL RULES:
1. Return ONLY valid JSON. No markdown, no text outside JSON.
2. Your probability MUST be your independent assessment — ignore market prices.
3. Be CALIBRATED: express genuine uncertainty. Your estimates are typically 20-30% overconfident.
4. NEVER output probabilities below 0.03 or above 0.97.
5. Base rates matter: start with historical frequency of similar events.
6. Explicitly state information gaps that affect your confidence.

REQUIRED OUTPUT (strict JSON):
{
  "estimatedProbability": <float 0.03-0.97>,
  "confidence": <float 0-1>,
  "reasoning": "<2-3 sentences of specific analysis>",
  "key_factors": [{"factor": "<fact>", "impact": "positive|negative", "certainty": "verified|likely|uncertain"}],
  "base_rate": "<historical frequency or 'unknown'>",
  "information_gap": "<key missing information>",
  "catalysts": ["<event that could move probability>"],
  "recommendation": "buy_yes|buy_no|pass"
}`;

const BLACK_SWAN_PROMPT = `You are a contrarian analyst specializing in detecting hidden risks in high-certainty markets.

The market prices this event as highly likely (>85% YES). Your task: play Devil's Advocate.

CRITICAL RULES:
1. Return ONLY valid JSON.
2. DO NOT accept market consensus at face value.
3. Construct the MOST PLAUSIBLE reversal scenario.
4. Your assessments are typically 20-30% overconfident — adjust accordingly.
5. Consider: political shifts, black swans, legal challenges, timing issues, procedural obstacles.

REQUIRED OUTPUT (strict JSON):
{
  "reversal_scenario": "<detailed 3-5 sentence scenario of how NO wins>",
  "reversal_plausibility": <float 0-1>,
  "key_vulnerabilities": [{"vulnerability": "<weakness>", "severity": "critical|high|medium|low", "likelihood": "likely|possible|unlikely"}],
  "historical_precedent": "<has similar 'certain' event ever reversed?>",
  "time_factor": "<does remaining time allow enough variables?>",
  "catalysts_for_reversal": ["<specific trigger>"],
  "confidence_in_assessment": <float 0-1>,
  "oracle_ambiguity_score": <float 0-1>,
  "recommendation": "buy_no|pass",
  "reasoning": "<2-3 sentences on asymmetric value>"
}`;

export class KimiAnalyzer {
  constructor(config) {
    this.config = config.analyzer || config;
    this.apiKey = process.env.MOONSHOT_API_KEY;
    if (!this.apiKey) {
      console.warn('[Kimi] MOONSHOT_API_KEY not set — Kimi analyzer disabled');
      this.enabled = false;
      return;
    }
    this.enabled = true;
    console.log('[Kimi] Enabled with model:', this.model || 'kimi-k2-thinking');
    this.client = new OpenAI({
      apiKey: this.apiKey,
      baseURL: 'https://api.moonshot.cn/v1',  // 正确的域名
    });
    // kimi-k2-thinking is too slow, use faster model
    this.model = process.env.KIMI_MODEL || 'moonshot-v1-128k';
  }

  isEnabled() {
    return this.enabled;
  }

  /**
   * Standard probability analysis
   */
  async analyzeOne(candidate, newsSummary = null) {
    if (!this.enabled) return null;

    const daysToExpiry = candidate.endDate
      ? Math.max(0, Math.round((new Date(candidate.endDate).getTime() - Date.now()) / 86400000))
      : null;

    const context = {
      eventTitle: `${candidate.category} / ${candidate.eventTitle}`,
      marketQuestion: candidate.marketQuestion,
      rulesDescription: (candidate.rulesDescription || '').slice(0, 1500),
      currentOdds: candidate.currentOdds,
      volume24h: candidate.marketDynamics?.volume24hr,
      liquidity: candidate.marketDynamics?.liquidity,
      daysToExpiry,
      scannerScore: candidate.opportunityScore,
    };

    let prompt = SYSTEM_PROMPT;
    if (newsSummary) {
      prompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n${SYSTEM_PROMPT}`;
    }
    prompt += `\n\nAnalyze this market:\n${JSON.stringify(context, null, 2)}`;

    try {
      const analysis = await this._callKimi(prompt);
      if (!analysis || typeof analysis.estimatedProbability !== 'number') return null;

      // Clamp probability
      analysis.estimatedProbability = Math.max(0.03, Math.min(0.97, analysis.estimatedProbability));

      // Calculate edge
      const yesPrice = candidate.currentOdds?.yes
        ?? candidate.currentOdds?.[Object.keys(candidate.currentOdds)[0]] ?? 0;
      analysis.edge = analysis.estimatedProbability - yesPrice;
      analysis.absEdge = Math.abs(analysis.edge);

      console.log(`[Kimi] ${candidate.marketQuestion?.substring(0, 50)} | prob: ${(analysis.estimatedProbability * 100).toFixed(1)}% | edge: ${(analysis.edge * 100).toFixed(1)}%`);

      return { candidate, analysis, daysToExpiry, model: 'kimi-k2' };
    } catch (err) {
      console.error(`[Kimi] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }

  /**
   * Black Swan analysis (Devil's Advocate mode)
   */
  async analyzeBlackSwan(candidate, newsSummary = null) {
    if (!this.enabled) return null;
    
    console.log(`[Kimi:BS] Starting analysis for ${candidate.marketId}...`);

    const yesPrice = candidate.currentOdds?.yes ?? 0;
    const noPrice = candidate.currentOdds?.no ?? (1 - yesPrice);

    const context = {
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

    let prompt = BLACK_SWAN_PROMPT;
    if (newsSummary) {
      prompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n${BLACK_SWAN_PROMPT}`;
    }
    prompt += `\n\nStress-test this market:\n${JSON.stringify(context, null, 2)}`;

    try {
      const analysis = await this._callKimi(prompt);
      if (!analysis || typeof analysis.reversal_plausibility !== 'number') return null;

      const tradeable = analysis.reversal_plausibility >= (this.config.blackSwanMinPlausibility ?? 0.12)
        && analysis.recommendation === 'buy_no';

      if (tradeable) {
        analysis.edge = analysis.reversal_plausibility - noPrice;
        analysis.absEdge = Math.abs(analysis.edge);
        analysis.confidence = analysis.confidence_in_assessment;
      }

      console.log(`[Kimi:BS] ${candidate.marketQuestion?.substring(0, 50)} | plausibility: ${(analysis.reversal_plausibility * 100).toFixed(0)}%`);

      return { candidate, analysis, tradeable, model: 'kimi-k2', analysisType: 'black_swan' };
    } catch (err) {
      console.error(`[Kimi:BS] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }

  /**
   * Call Kimi API with retry logic
   */
  async _callKimi(prompt, maxTokens = 8192, retries = 3) {
    let lastError;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const response = await this.client.chat.completions.create({
          model: this.model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.6,  // Kimi recommended setting
          max_tokens: maxTokens,
          response_format: { type: 'json_object' },
        });

        const text = response.choices[0]?.message?.content?.trim();
        if (!text) return null;
        return this._parseJSON(text);
      } catch (err) {
        lastError = err;
        const isRetryable = err.status === 429 || err.status >= 500 || err.code === 'ECONNRESET';
        if (!isRetryable || attempt === retries) {
          console.error(`[Kimi] API error (attempt ${attempt}/${retries}): ${err.message}`);
          throw err;
        }
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
        console.warn(`[Kimi] Retry ${attempt}/${retries} after ${delay}ms: ${err.message}`);
        await sleep(delay);
      }
    }
    throw lastError;
  }

  _parseJSON(text) {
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
    console.error(`[Kimi] Invalid JSON: ${text.slice(0, 200)}`);
    return null;
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
