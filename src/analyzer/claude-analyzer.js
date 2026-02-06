/**
 * Claude Analyzer — Claude Sonnet for deep probability verification
 * 
 * Used as a second-stage validator when Gemini flags tradeable opportunities.
 * Claude has better calibration than Gemini for nuanced reasoning.
 */

import Anthropic from '@anthropic-ai/sdk';

const SYSTEM_PROMPT = `You are a calibrated probability estimation model for prediction market analysis.

CRITICAL RULES:
1. Return ONLY valid JSON. No markdown, no text outside JSON.
2. Your probability MUST be your independent assessment — ignore market prices.
3. Be genuinely uncertain when appropriate. Your raw estimates tend to be 20-25% overconfident.
4. NEVER output probabilities below 0.03 or above 0.97.
5. Base rates are essential: what percentage of similar historical events had this outcome?
6. Explicitly identify what information you lack that would change your estimate.

REQUIRED OUTPUT (strict JSON):
{
  "estimatedProbability": <float 0.03-0.97>,
  "confidence": <float 0-1>,
  "reasoning": "<2-3 sentences of specific, verifiable analysis>",
  "key_factors": [{"factor": "<specific fact>", "impact": "positive|negative", "certainty": "verified|likely|uncertain"}],
  "base_rate": "<historical frequency of similar events, or 'unknown'>",
  "information_gap": "<key missing information that affects estimate>",
  "catalysts": ["<specific event that could move probability>"],
  "oracle_ambiguity_score": <float 0-1, how likely is resolution dispute?>,
  "recommendation": "buy_yes|buy_no|pass"
}`;

const BLACK_SWAN_PROMPT = `You are a contrarian analyst specializing in detecting hidden risks in high-certainty markets.

The market prices this event as highly likely (>85% YES). Your task: play Devil's Advocate.

CRITICAL RULES:
1. Return ONLY valid JSON.
2. DO NOT accept market consensus at face value.
3. Construct the MOST PLAUSIBLE reversal scenario — what chain of events causes NO to win?
4. Be honest about your calibration: your raw assessments are ~25% overconfident.
5. Consider: political shifts, black swan events, legal challenges, timing issues, procedural obstacles.
6. Events with long time horizons have MORE variables — don't underestimate what can change.

REQUIRED OUTPUT (strict JSON):
{
  "reversal_scenario": "<detailed 3-5 sentence scenario of how NO wins>",
  "reversal_plausibility": <float 0-1>,
  "key_vulnerabilities": [{"vulnerability": "<specific weakness in YES thesis>", "severity": "critical|high|medium|low", "likelihood": "likely|possible|unlikely"}],
  "historical_precedent": "<has a similar 'certain' event ever reversed? example if yes>",
  "time_factor": "<does remaining time allow enough variables to matter?>",
  "catalysts_for_reversal": ["<specific event that could trigger NO>"],
  "confidence_in_assessment": <float 0-1>,
  "oracle_ambiguity_score": <float 0-1>,
  "recommendation": "buy_no|pass",
  "reasoning": "<2-3 sentences on whether NO offers asymmetric value>"
}`;

export class ClaudeAnalyzer {
  constructor(config) {
    this.config = config.analyzer || config;
    this.apiKey = process.env.ANTHROPIC_API_KEY;
    if (!this.apiKey) {
      console.warn('[Claude] ANTHROPIC_API_KEY not set — Claude analyzer disabled');
      this.enabled = false;
      return;
    }
    this.enabled = true;
    this.client = new Anthropic({ apiKey: this.apiKey });
    this.model = process.env.CLAUDE_MODEL || 'claude-sonnet-4-20250514';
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

    let userPrompt = '';
    if (newsSummary) {
      userPrompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n`;
    }
    userPrompt += `Analyze this market:\n${JSON.stringify(context, null, 2)}`;

    try {
      const analysis = await this._callClaude(SYSTEM_PROMPT, userPrompt);
      if (!analysis || typeof analysis.estimatedProbability !== 'number') return null;

      // Clamp probability
      analysis.estimatedProbability = Math.max(0.03, Math.min(0.97, analysis.estimatedProbability));

      // Calculate edge
      const yesPrice = candidate.currentOdds?.yes
        ?? candidate.currentOdds?.[Object.keys(candidate.currentOdds)[0]] ?? 0;
      analysis.edge = analysis.estimatedProbability - yesPrice;
      analysis.absEdge = Math.abs(analysis.edge);

      console.log(`[Claude] ${candidate.marketQuestion?.substring(0, 50)} | prob: ${(analysis.estimatedProbability * 100).toFixed(1)}% | edge: ${(analysis.edge * 100).toFixed(1)}%`);

      return { candidate, analysis, daysToExpiry, model: 'claude-sonnet' };
    } catch (err) {
      console.error(`[Claude] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }

  /**
   * Black Swan analysis (Devil's Advocate mode)
   */
  async analyzeBlackSwan(candidate, newsSummary = null) {
    if (!this.enabled) return null;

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

    let userPrompt = '';
    if (newsSummary) {
      userPrompt = `RECENT NEWS (last 48h):\n${newsSummary}\n\n`;
    }
    userPrompt += `Stress-test this market:\n${JSON.stringify(context, null, 2)}`;

    try {
      const analysis = await this._callClaude(BLACK_SWAN_PROMPT, userPrompt);
      if (!analysis || typeof analysis.reversal_plausibility !== 'number') return null;

      const tradeable = analysis.reversal_plausibility >= (this.config.blackSwanMinPlausibility ?? 0.12)
        && analysis.recommendation === 'buy_no';

      if (tradeable) {
        analysis.edge = analysis.reversal_plausibility - noPrice;
        analysis.absEdge = Math.abs(analysis.edge);
        analysis.confidence = analysis.confidence_in_assessment;
      }

      console.log(`[Claude:BS] ${candidate.marketQuestion?.substring(0, 50)} | plausibility: ${(analysis.reversal_plausibility * 100).toFixed(0)}%`);

      return { candidate, analysis, tradeable, model: 'claude-sonnet', analysisType: 'black_swan' };
    } catch (err) {
      console.error(`[Claude:BS] Error for ${candidate.marketId}:`, err.message);
      return null;
    }
  }

  /**
   * Call Claude API with retry logic
   */
  async _callClaude(systemPrompt, userPrompt, retries = 3) {
    let lastError;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const response = await this.client.messages.create({
          model: this.model,
          max_tokens: 4096,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        });

        const text = response.content[0]?.text?.trim();
        if (!text) return null;
        return this._parseJSON(text);
      } catch (err) {
        lastError = err;
        const isRetryable = err.status === 429 || err.status >= 500 || err.code === 'ECONNRESET';
        if (!isRetryable || attempt === retries) {
          console.error(`[Claude] API error (attempt ${attempt}/${retries}): ${err.message}`);
          throw err;
        }
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
        console.warn(`[Claude] Retry ${attempt}/${retries} after ${delay}ms: ${err.message}`);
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
      // Try stripping markdown
      const stripped = text.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
      try { return JSON.parse(stripped); } catch (e) { /* fallback 1 failed */ }
      const jsonMatch = stripped.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try { return JSON.parse(jsonMatch[0]); } catch (e) { /* fallback 2 failed */ }
      }
    }
    console.error(`[Claude] Invalid JSON: ${text.slice(0, 200)}`);
    return null;
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
