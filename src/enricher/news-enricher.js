/**
 * News Enricher v2
 * 
 * Priority: Grok (X/Twitter) → GNews → NewsAPI
 * Grok has LIVE access to X posts — best for breaking news!
 */

import { GoogleGenAI } from '@google/genai';
import { GrokNewsEnricher } from './grok-news.js';

export class NewsEnricher {
  constructor(config) {
    this.config = config.news || config;
    this.maxArticles = this.config.maxArticles || 5;
    this.hoursLookback = this.config.hoursLookback || 48;
    
    // API keys
    this.xaiKey = process.env.XAI_API_KEY;
    this.gnewsKey = process.env.GNEWS_API_KEY;
    this.newsapiKey = process.env.NEWS_API_KEY;
    this.geminiKey = process.env.GEMINI_API_KEY;

    // Initialize Grok (priority 1)
    if (this.xaiKey) {
      this.grok = new GrokNewsEnricher({ apiKey: this.xaiKey });
      this.provider = 'grok';
      console.log('[News] Using Grok (X/Twitter) as primary news source');
    } else if (this.gnewsKey) {
      this.provider = 'gnews';
      console.log('[News] Using GNews as news source');
    } else if (this.newsapiKey) {
      this.provider = 'newsapi';
      console.log('[News] Using NewsAPI as news source');
    } else {
      this.provider = null;
      console.warn('[News] No news API configured (XAI_API_KEY, GNEWS_API_KEY, or NEWS_API_KEY)');
    }

    this.enabled = this.provider !== null;

    // Gemini for summarization (when not using Grok)
    if (this.geminiKey && this.config.summarizeWithGemini !== false) {
      this.gemini = new GoogleGenAI({ apiKey: this.geminiKey });
      this.summarizeEnabled = true;
    } else {
      this.summarizeEnabled = false;
    }

    this.cache = new Map();  // Simple in-memory cache
  }

  isEnabled() {
    return this.enabled;
  }

  /**
   * Enrich an event with recent news
   * @param {Object} event - Event with title, description
   * @returns {Object|null} {summary, severity, articles}
   */
  async enrichEvent(event) {
    if (!this.enabled) return null;

    const cacheKey = event.eventId || event.id || event.title;
    
    // Check cache (valid for 30 min for Grok, 1 hour for others)
    const cacheTime = this.provider === 'grok' ? 1800000 : 3600000;
    if (this.cache.has(cacheKey)) {
      const cached = this.cache.get(cacheKey);
      if (Date.now() - cached.timestamp < cacheTime) {
        return cached.data;
      }
    }

    try {
      let data;

      // Use Grok if available (priority)
      if (this.provider === 'grok' && this.grok) {
        const result = await this.grok.getMarketNews({
          eventTitle: event.eventTitle || event.title,
          marketQuestion: event.marketQuestion,
          category: event.category,
        });

        if (result?.summary) {
          data = {
            summary: result.summary,
            severity: 0.5,  // Grok doesn't return severity, estimate
            source: 'grok/x',
            fetchedAt: result.timestamp,
          };
        }
      }

      // Fallback to traditional news APIs
      if (!data) {
        const keywords = this._extractKeywords(event);
        if (keywords.length === 0) return null;

        const articles = await this._fetchNews(keywords);
        if (!articles || articles.length === 0) {
          return { summary: null, severity: 0, articles: [] };
        }

        // Summarize with Gemini
        let summary = null;
        let severity = 0;
        if (this.summarizeEnabled && articles.length > 0) {
          const result = await this._summarizeAndAssess(articles, event);
          summary = result.summary;
          severity = result.severity;
        } else {
          summary = articles.slice(0, 3).map(a => `- ${a.title}`).join('\n');
          severity = articles.length >= 3 ? 0.5 : 0.3;
        }

        data = { summary, severity, articles, source: this.provider, fetchedAt: new Date().toISOString() };
      }

      // Evict oldest entries if cache exceeds 500 items
      if (this.cache.size >= 500) {
        this.pruneCache();
        // If still too large after pruning, remove oldest 100
        if (this.cache.size >= 500) {
          const keys = Array.from(this.cache.keys());
          for (let i = 0; i < 100 && i < keys.length; i++) {
            this.cache.delete(keys[i]);
          }
        }
      }

      // Cache result
      this.cache.set(cacheKey, { data, timestamp: Date.now() });
      return data;

    } catch (err) {
      console.error(`[News] Error enriching ${event.title?.slice(0, 50)}:`, err.message);
      return null;
    }
  }

  /**
   * Batch enrich multiple events
   */
  async enrichBatch(events) {
    const results = {};
    for (const event of events) {
      const key = event.eventId || event.id || event.marketId;
      results[key] = await this.enrichEvent(event);
      // Rate limit: Grok can handle faster
      await sleep(this.provider === 'grok' ? 300 : 500);
    }
    return results;
  }

  /**
   * Get breaking news (Grok only)
   */
  async getBreakingNews(categories) {
    if (this.grok) {
      return this.grok.getBreakingNews(categories);
    }
    return null;
  }

  /**
   * Analyze sentiment (Grok only)
   */
  async analyzeSentiment(topic) {
    if (this.grok) {
      return this.grok.analyzeSentiment(topic);
    }
    return null;
  }

  /**
   * Extract keywords from event for news search
   */
  _extractKeywords(event) {
    const text = `${event.title || ''} ${event.eventTitle || ''} ${event.marketQuestion || ''}`;
    
    const stopWords = new Set([
      'will', 'the', 'a', 'an', 'be', 'is', 'are', 'was', 'were', 'by', 'in', 'on', 'at',
      'to', 'for', 'of', 'with', 'as', 'this', 'that', 'it', 'and', 'or', 'but', 'if',
      'before', 'after', 'during', 'while', 'until', 'since', 'about', 'into', 'through',
      'between', 'under', 'over', 'above', 'below', 'up', 'down', 'out', 'off', 'away',
      'next', 'first', 'last', 'new', 'old', 'big', 'small', 'long', 'short', 'high', 'low',
    ]);

    const words = text
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2 && !stopWords.has(w.toLowerCase()))
      .slice(0, 5);

    return words;
  }

  /**
   * Fetch news from configured provider
   */
  async _fetchNews(keywords) {
    const query = keywords.join(' ');
    
    if (this.provider === 'gnews' && this.gnewsKey) {
      return this._fetchGNews(query);
    } else if (this.provider === 'newsapi' && this.newsapiKey) {
      return this._fetchNewsAPI(query);
    }
    return [];
  }

  /**
   * Fetch from GNews.io
   */
  async _fetchGNews(query) {
    const url = new URL('https://gnews.io/api/v4/search');
    url.searchParams.set('q', query);
    url.searchParams.set('lang', 'en');
    url.searchParams.set('max', String(this.maxArticles));
    url.searchParams.set('apikey', this.gnewsKey);

    const response = await fetch(url.toString());
    if (!response.ok) {
      console.error(`[News:GNews] API error: ${response.status}`);
      return [];
    }

    const data = await response.json();
    return (data.articles || []).map(a => ({
      title: a.title,
      description: a.description,
      source: a.source?.name,
      publishedAt: a.publishedAt,
      url: a.url,
    }));
  }

  /**
   * Fetch from NewsAPI.org
   */
  async _fetchNewsAPI(query) {
    const fromDate = new Date(Date.now() - this.hoursLookback * 3600000).toISOString();
    const url = new URL('https://newsapi.org/v2/everything');
    url.searchParams.set('q', query);
    url.searchParams.set('from', fromDate);
    url.searchParams.set('language', 'en');
    url.searchParams.set('sortBy', 'relevancy');
    url.searchParams.set('pageSize', String(this.maxArticles));
    url.searchParams.set('apiKey', this.newsapiKey);

    const response = await fetch(url.toString());
    if (!response.ok) {
      console.error(`[News:NewsAPI] API error: ${response.status}`);
      return [];
    }

    const data = await response.json();
    return (data.articles || []).map(a => ({
      title: a.title,
      description: a.description,
      source: a.source?.name,
      publishedAt: a.publishedAt,
      url: a.url,
    }));
  }

  /**
   * Summarize articles and assess severity with Gemini
   */
  async _summarizeAndAssess(articles, event) {
    const articlesText = articles.map((a, i) => 
      `[${i+1}] ${a.title} (${a.source}, ${a.publishedAt?.slice(0,10)})\n${a.description || ''}`
    ).join('\n\n');

    const prompt = `Summarize these news articles as they relate to the prediction market event: "${event.title || event.eventTitle || event.marketQuestion}"

NEWS ARTICLES:
${articlesText}

Return JSON:
{
  "summary": "<2-3 sentence summary of key developments>",
  "severity": <float 0-1, how significantly could this news change the event's probability? 0=irrelevant, 1=game-changing>,
  "direction": "increases_yes|increases_no|neutral|mixed"
}`;

    try {
      const response = await this.gemini.models.generateContent({
        model: 'gemini-2.0-flash',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: { temperature: 0.3, maxOutputTokens: 1024, responseMimeType: 'application/json' },
      });

      const text = response.text?.trim();
      if (!text) return { summary: null, severity: 0 };

      const result = JSON.parse(text);
      return {
        summary: result.summary || null,
        severity: Number(result.severity) || 0,
        direction: result.direction,
      };
    } catch (err) {
      console.error('[News] Summarization error:', err.message);
      return { summary: articles.slice(0, 2).map(a => a.title).join('; '), severity: 0.3 };
    }
  }

  clearCache() {
    this.cache.clear();
  }

  /**
   * Prune expired cache entries (TTL-based eviction)
   */
  pruneCache() {
    const cacheTime = this.provider === 'grok' ? 1800000 : 3600000;
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now - entry.timestamp > cacheTime) {
        this.cache.delete(key);
      }
    }
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
