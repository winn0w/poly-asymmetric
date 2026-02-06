/**
 * ScanMetrics — Lightweight in-memory metrics collector for scan cycle observability.
 * No external dependencies.
 */

export class ScanMetrics {
  constructor() {
    this.timers = {};       // label → { start, elapsed }
    this.counters = {};     // name → { value, tags }
    this.gauges = {};       // name → { value, tags }
  }

  /**
   * Start a named timer
   */
  startTimer(label) {
    this.timers[label] = { start: Date.now(), elapsed: null };
  }

  /**
   * Stop a named timer, store elapsed ms
   */
  stopTimer(label) {
    const t = this.timers[label];
    if (t && t.start) {
      t.elapsed = Date.now() - t.start;
    }
    return t?.elapsed ?? 0;
  }

  /**
   * Increment a counter by amount (default 1)
   */
  increment(name, amount = 1, tags = null) {
    if (!this.counters[name]) {
      this.counters[name] = { value: 0, tags };
    }
    this.counters[name].value += amount;
  }

  /**
   * Set a gauge value
   */
  gauge(name, value, tags = null) {
    this.gauges[name] = { value, tags };
  }

  /**
   * Get timer elapsed ms
   */
  getTimer(label) {
    return this.timers[label]?.elapsed ?? null;
  }

  /**
   * Get counter value
   */
  getCounter(name) {
    return this.counters[name]?.value ?? 0;
  }

  /**
   * Get gauge value
   */
  getGauge(name) {
    return this.gauges[name]?.value ?? null;
  }

  /**
   * Generate human-readable summary string
   */
  summary() {
    const parts = [];

    // Timers
    const timerEntries = Object.entries(this.timers)
      .filter(([, t]) => t.elapsed !== null)
      .map(([label, t]) => `${label}=${t.elapsed}ms`);
    if (timerEntries.length) {
      parts.push(`Timers: ${timerEntries.join(', ')}`);
    }

    // Counters
    const counterEntries = Object.entries(this.counters)
      .map(([name, c]) => `${name}=${c.value}`);
    if (counterEntries.length) {
      parts.push(`Counters: ${counterEntries.join(', ')}`);
    }

    // Gauges
    const gaugeEntries = Object.entries(this.gauges)
      .map(([name, g]) => {
        const val = typeof g.value === 'number' ? g.value.toFixed(2) : g.value;
        return `${name}=${val}`;
      });
    if (gaugeEntries.length) {
      parts.push(`Gauges: ${gaugeEntries.join(', ')}`);
    }

    return parts.length ? `[Metrics] ${parts.join(' | ')}` : '[Metrics] (empty)';
  }
}
