/**
 * Polymarket Gamma API client
 * Handles all communication with Polymarket's public API
 */

const DEFAULT_BASE_URL = 'https://gamma-api.polymarket.com';

export class PolymarketAPI {
  constructor(baseUrl = DEFAULT_BASE_URL) {
    this.baseUrl = baseUrl;
  }

  /**
   * Fetch events with filters
   * @param {Object} params - Query parameters
   * @returns {Promise<Array>} Event objects with nested markets
   */
  async getEvents(params = {}) {
    const defaults = {
      active: true,
      closed: false,
      order: 'volume24hr',
      ascending: false,
      limit: 100,
    };
    const query = { ...defaults, ...params };
    return this._fetch('/events', query);
  }

  /**
   * Fetch markets with filters
   * @param {Object} params - Query parameters
   * @returns {Promise<Array>} Market objects
   */
  async getMarkets(params = {}) {
    const defaults = {
      active: true,
      closed: false,
      order: 'volume24hr',
      ascending: false,
      limit: 100,
    };
    const query = { ...defaults, ...params };
    return this._fetch('/markets', query);
  }

  /**
   * Fetch a single market by ID or slug
   * @param {string} id - Market ID or slug
   * @returns {Promise<Object>} Market object
   */
  async getMarket(id) {
    const results = await this._fetch('/markets', { id });
    return results?.[0] || null;
  }

  /**
   * Fetch a single event by ID
   * @param {string} id - Event ID
   * @returns {Promise<Object>} Event object with markets
   */
  async getEvent(id) {
    const results = await this._fetch('/events', { id });
    return results?.[0] || null;
  }

  /**
   * Paginated fetch of all events matching criteria
   * @param {Object} params - Base query parameters
   * @param {number} maxPages - Maximum pages to fetch
   * @returns {AsyncGenerator<Object>} Yields event objects
   */
  async *getAllEvents(params = {}, maxPages = 10) {
    let offset = 0;
    const limit = params.limit || 100;

    for (let page = 0; page < maxPages; page++) {
      const events = await this.getEvents({ ...params, limit, offset });
      if (!events || events.length === 0) break;

      for (const event of events) {
        yield event;
      }

      if (events.length < limit) break;
      offset += limit;

      // Rate limiting: 200ms between pages
      await sleep(200);
    }
  }

  /**
   * Internal fetch helper with retry logic
   */
  async _fetch(path, params = {}, retries = 3) {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const response = await fetch(url.toString(), {
          headers: {
            'Accept': 'application/json',
            'User-Agent': 'PolyAsymmetric/0.1',
          },
          signal: AbortSignal.timeout(15000),
        });

        if (!response.ok) {
          if (response.status === 429) {
            // Rate limited — exponential backoff
            const waitMs = 1000 * Math.pow(2, attempt);
            console.warn(`[API] Rate limited, waiting ${waitMs}ms...`);
            await sleep(waitMs);
            continue;
          }
          throw new Error(`API ${response.status}: ${response.statusText}`);
        }

        return await response.json();
      } catch (err) {
        if (attempt === retries) throw err;
        await sleep(500 * attempt);
      }
    }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
