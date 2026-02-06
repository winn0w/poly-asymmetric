import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ScanMetrics } from './metrics.js';

describe('ScanMetrics', () => {
  describe('timers', () => {
    it('should track elapsed time', async () => {
      const m = new ScanMetrics();
      m.startTimer('test');
      await new Promise(r => setTimeout(r, 10));
      const elapsed = m.stopTimer('test');
      assert.ok(elapsed >= 5, `elapsed should be >= 5ms, got ${elapsed}`);
      assert.equal(m.getTimer('test'), elapsed);
    });

    it('should return 0 for unstarted timer', () => {
      const m = new ScanMetrics();
      assert.equal(m.stopTimer('missing'), 0);
    });

    it('should return null for unset timer via getTimer', () => {
      const m = new ScanMetrics();
      assert.equal(m.getTimer('missing'), null);
    });
  });

  describe('counters', () => {
    it('should increment by 1 by default', () => {
      const m = new ScanMetrics();
      m.increment('rejections');
      m.increment('rejections');
      assert.equal(m.getCounter('rejections'), 2);
    });

    it('should increment by custom amount', () => {
      const m = new ScanMetrics();
      m.increment('trades', 5);
      assert.equal(m.getCounter('trades'), 5);
    });

    it('should return 0 for unknown counter', () => {
      const m = new ScanMetrics();
      assert.equal(m.getCounter('unknown'), 0);
    });
  });

  describe('gauges', () => {
    it('should set and get gauge value', () => {
      const m = new ScanMetrics();
      m.gauge('exposure', 1234.56);
      assert.equal(m.getGauge('exposure'), 1234.56);
    });

    it('should overwrite gauge on re-set', () => {
      const m = new ScanMetrics();
      m.gauge('exposure', 100);
      m.gauge('exposure', 200);
      assert.equal(m.getGauge('exposure'), 200);
    });

    it('should return null for unknown gauge', () => {
      const m = new ScanMetrics();
      assert.equal(m.getGauge('unknown'), null);
    });
  });

  describe('summary', () => {
    it('should format empty metrics', () => {
      const m = new ScanMetrics();
      assert.equal(m.summary(), '[Metrics] (empty)');
    });

    it('should include all metric types in summary', () => {
      const m = new ScanMetrics();
      m.timers.scan = { start: 0, elapsed: 150 };
      m.increment('trades', 3);
      m.gauge('exposure', 500);

      const s = m.summary();
      assert.ok(s.includes('scan=150ms'), `should contain timer: ${s}`);
      assert.ok(s.includes('trades=3'), `should contain counter: ${s}`);
      assert.ok(s.includes('exposure=500.00'), `should contain gauge: ${s}`);
    });

    it('should skip timer sections with no elapsed', () => {
      const m = new ScanMetrics();
      m.startTimer('pending');  // started but never stopped
      m.increment('x');
      const s = m.summary();
      assert.ok(!s.includes('pending'), 'unfinished timer should not appear');
      assert.ok(s.includes('x=1'), 'counter should appear');
    });
  });
});
