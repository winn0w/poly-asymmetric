/**
 * Grok News Enricher — Uses xAI Grok to get real-time X/Twitter news
 * Grok has live access to X posts, making it ideal for breaking news
 */

export class GrokNewsEnricher {
  constructor(config = {}) {
    this.apiKey = config.apiKey || process.env.XAI_API_KEY;
    this.baseUrl = 'https://api.x.ai/v1';
    this.model = config.model || 'grok-3-latest';
    this.enabled = !!this.apiKey;
    
    if (!this.enabled) {
      console.log('[Grok] XAI_API_KEY not set — Grok news disabled');
    } else {
      console.log('[Grok] Enabled with model:', this.model);
    }
  }

  /**
   * Get latest news/sentiment from X for a market
   */
  async getMarketNews(market, options = {}) {
    if (!this.enabled) return null;

    const { eventTitle, marketQuestion, category } = market;
    const maxTokens = options.maxTokens || 500;

    const prompt = `You have real-time access to X (Twitter). Search for the latest posts and news about:

Event: ${eventTitle}
Question: ${marketQuestion}
Category: ${category || 'general'}

Provide a brief summary (2-3 paragraphs) of:
1. **Latest developments** — What are people saying in the last 24-48 hours?
2. **Sentiment** — Is the crowd bullish, bearish, or divided?
3. **Key voices** — Any notable accounts or experts weighing in?
4. **Breaking news** — Anything that could move this market significantly?

Be concise and factual. Focus on information that could affect the probability of this outcome.
If there's no significant recent discussion, say so briefly.`;

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            {
              role: 'system',
              content: 'You are a news analyst with real-time access to X/Twitter. Provide factual, concise market intelligence. Focus on information that could affect prediction market probabilities.'
            },
            { role: 'user', content: prompt }
          ],
          max_tokens: maxTokens,
          temperature: 0.3,
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        console.error('[Grok] API error:', response.status, error);
        return null;
      }

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content;

      if (!content) {
        console.error('[Grok] Empty response');
        return null;
      }

      return {
        summary: content,
        model: this.model,
        timestamp: new Date().toISOString(),
      };

    } catch (err) {
      console.error('[Grok] Request failed:', err.message);
      return null;
    }
  }

  /**
   * Get breaking news that could affect prediction markets
   */
  async getBreakingNews(categories = ['politics', 'geopolitics', 'economics']) {
    if (!this.enabled) return null;

    const prompt = `You have real-time access to X (Twitter). Scan for BREAKING NEWS in the last few hours that could significantly impact prediction markets.

Focus on these categories: ${categories.join(', ')}

For each breaking story, provide:
- **Headline**: One-line summary
- **Impact**: Which prediction markets might be affected?
- **Direction**: Would this make YES or NO more likely?
- **Confidence**: How confirmed is this news?

Only include genuinely significant news that could move markets. If nothing major is happening, say "No significant breaking news."

Format as a brief bullet list.`;

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            {
              role: 'system',
              content: 'You are a breaking news scanner for prediction markets. Only report confirmed, significant developments. Be factual and concise.'
            },
            { role: 'user', content: prompt }
          ],
          max_tokens: 600,
          temperature: 0.2,
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        console.error('[Grok] Breaking news API error:', response.status, error);
        return null;
      }

      const data = await response.json();
      return {
        news: data.choices?.[0]?.message?.content || null,
        timestamp: new Date().toISOString(),
      };

    } catch (err) {
      console.error('[Grok] Breaking news request failed:', err.message);
      return null;
    }
  }

  /**
   * Analyze sentiment for a specific topic on X
   */
  async analyzeSentiment(topic) {
    if (!this.enabled) return null;

    const prompt = `Analyze the current sentiment on X (Twitter) about: "${topic}"

Provide:
1. **Overall sentiment**: Bullish / Bearish / Neutral / Mixed (pick one)
2. **Confidence**: High / Medium / Low
3. **Key themes**: What are the main arguments on each side?
4. **Notable shifts**: Has sentiment changed recently?

Keep it brief (1-2 paragraphs).`;

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'user', content: prompt }
          ],
          max_tokens: 300,
          temperature: 0.3,
        }),
      });

      if (!response.ok) {
        return null;
      }

      const data = await response.json();
      return {
        analysis: data.choices?.[0]?.message?.content || null,
        timestamp: new Date().toISOString(),
      };

    } catch (err) {
      console.error('[Grok] Sentiment analysis failed:', err.message);
      return null;
    }
  }
}

export default GrokNewsEnricher;
