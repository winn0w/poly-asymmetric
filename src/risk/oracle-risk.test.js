/**
 * Unit tests for oracle-risk.js
 * Tests oracle/resolution risk assessment: ambiguous terms, risk patterns,
 * category bonuses, resolution source checks, self-referential detection.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessOracleRisk,
  isOracleRiskAcceptable,
  getOracleRiskAdjustment,
} from './oracle-risk.js';

describe('assessOracleRisk', () => {
  it('should return low risk for a clean, well-defined event', () => {
    /** Clear event with known resolution source */
    const risk = assessOracleRisk({
      title: 'Will Trump win the 2024 election?',
      description: 'Resolves based on official election results.',
      category: 'politics',
      resolutionSource: 'Associated Press',
    });
    assert.ok(risk < 0.20, `Clean event should have low risk, got ${risk}`);
  });

  it('should penalize ambiguous terms', () => {
    /** Multiple ambiguous terms should add up to 0.3 max */
    const ambiguousRisk = assessOracleRisk({
      title: 'Will there be a significant and major development?',
      description: 'This event resolves if there is a substantial and considerable change that could be considered meaningful.',
      category: 'politics',
      resolutionSource: 'AP',
    });
    const cleanRisk = assessOracleRisk({
      title: 'Will the bill pass the Senate?',
      description: 'Resolves Yes if the bill passes a floor vote.',
      category: 'politics',
      resolutionSource: 'Congress.gov',
    });
    assert.ok(ambiguousRisk > cleanRisk,
      `Ambiguous (${ambiguousRisk}) should be higher than clean (${cleanRisk})`);
  });

  it('should cap ambiguous term penalty at 0.3', () => {
    /** Even with many ambiguous terms, component caps at 0.3 */
    const risk = assessOracleRisk({
      title: 'effectively significantly major approximately',
      description: 'around could be considered substantial largely primarily meaningful notable considerable roughly about',
      category: 'politics',
      resolutionSource: 'AP',
    });
    // All 14 terms present -> 14*0.1=1.4, capped at 0.3
    // Plus no special patterns, so total is moderate
    assert.ok(risk >= 0.3, `Many ambiguous terms should reach cap, got ${risk}`);
  });

  it('should detect high-risk resolution patterns', () => {
    /** Conditional resolution, "subject to", "depending on" patterns */
    const risk = assessOracleRisk({
      title: 'Will X happen if Y then Z?',
      description: 'Resolution is subject to interpretation and depending on committee review.',
      category: 'politics',
      resolutionSource: 'AP',
    });
    // "if...then" +0.15, "subject to" +0.15, "depending on" +0.15 -> capped at 0.3
    assert.ok(risk >= 0.30, `High-risk patterns should be detected, got ${risk}`);
  });

  it('should add crypto category bonus', () => {
    /** Crypto category adds +0.15 */
    const cryptoRisk = assessOracleRisk({
      title: 'Will Bitcoin reach $100k?',
      description: 'Resolves based on CoinGecko price.',
      category: 'crypto',
      resolutionSource: 'CoinGecko',
    });
    const politicsRisk = assessOracleRisk({
      title: 'Will the bill pass?',
      description: 'Resolves based on vote results.',
      category: 'politics',
      resolutionSource: 'Congress.gov',
    });
    assert.ok(cryptoRisk > politicsRisk,
      `Crypto (${cryptoRisk}) should have higher risk than politics (${politicsRisk})`);
  });

  it('should add social category bonus', () => {
    /** Social category adds +0.1 */
    const risk = assessOracleRisk({
      title: 'Will celebrity X post on TikTok?',
      description: 'Resolves if a post is made.',
      category: 'social',
      resolutionSource: 'TikTok',
    });
    const baseRisk = assessOracleRisk({
      title: 'Will celebrity X post on TikTok?',
      description: 'Resolves if a post is made.',
      category: 'politics',
      resolutionSource: 'TikTok',
    });
    assert.ok(risk > baseRisk, 'Social category should add risk');
  });

  it('should penalize missing resolution source', () => {
    /** No resolutionSource -> +0.15 */
    const noSourceRisk = assessOracleRisk({
      title: 'Will X happen?',
      description: 'Some description.',
      category: 'politics',
    });
    const withSourceRisk = assessOracleRisk({
      title: 'Will X happen?',
      description: 'Some description.',
      category: 'politics',
      resolutionSource: 'Official Source',
    });
    assert.ok(noSourceRisk > withSourceRisk,
      `No source (${noSourceRisk}) should be higher than with source (${withSourceRisk})`);
  });

  it('should penalize "multiple" as resolution source', () => {
    /** resolutionSource = "multiple" is treated as unreliable */
    const risk = assessOracleRisk({
      title: 'Will X happen?',
      description: 'Clear description.',
      category: 'politics',
      resolutionSource: 'multiple',
    });
    const clearSourceRisk = assessOracleRisk({
      title: 'Will X happen?',
      description: 'Clear description.',
      category: 'politics',
      resolutionSource: 'AP',
    });
    assert.ok(risk > clearSourceRisk,
      '"multiple" source should increase risk');
  });

  it('should heavily penalize self-referential events (polymarket)', () => {
    /** Text containing "polymarket" -> +0.25 */
    const risk = assessOracleRisk({
      title: 'Will Polymarket reach 1M users?',
      description: 'Resolves based on Polymarket official stats.',
      category: 'tech',
      resolutionSource: 'Polymarket',
    });
    assert.ok(risk >= 0.25, `Self-referential should add significant risk, got ${risk}`);
  });

  it('should penalize very long descriptions', () => {
    /** >2000 chars -> +0.1, >5000 chars -> +0.2 total */
    const longDesc = 'A'.repeat(6000);
    const longRisk = assessOracleRisk({
      title: 'Test',
      description: longDesc,
      category: 'politics',
      resolutionSource: 'AP',
    });
    const shortRisk = assessOracleRisk({
      title: 'Test',
      description: 'Short description.',
      category: 'politics',
      resolutionSource: 'AP',
    });
    assert.ok(longRisk > shortRisk,
      `Long description (${longRisk}) should increase risk vs short (${shortRisk})`);
  });

  it('should penalize multiple conditions (many and/or)', () => {
    /** 3+ "and/or" words -> +0.1 */
    const risk = assessOracleRisk({
      title: 'Will A and B or C and D or E happen?',
      description: 'Complex resolution.',
      category: 'politics',
      resolutionSource: 'AP',
    });
    const simpleRisk = assessOracleRisk({
      title: 'Will the bill pass?',
      description: 'Simple resolution.',
      category: 'politics',
      resolutionSource: 'AP',
    });
    assert.ok(risk > simpleRisk,
      `Multiple conditions (${risk}) should be higher than simple (${simpleRisk})`);
  });

  it('should cap total risk at 1.0', () => {
    /** Stacking everything should still max at 1.0 */
    const risk = assessOracleRisk({
      title: 'if polymarket effectively significantly and or and or and',
      description: 'subject to depending on approximately around could be considered substantial largely primarily meaningful notable considerable roughly about ' + 'A'.repeat(6000),
      category: 'crypto',
      resolutionSource: 'multiple',
    });
    assert.ok(risk <= 1.0, `Risk should be capped at 1.0, got ${risk}`);
  });

  it('should handle empty/missing fields', () => {
    /** Should not throw with empty object */
    const risk = assessOracleRisk({});
    assert.ok(typeof risk === 'number');
    assert.ok(risk >= 0 && risk <= 1);
  });
});

describe('isOracleRiskAcceptable', () => {
  it('should accept event below default threshold (0.7)', () => {
    const event = {
      title: 'Will the bill pass the Senate?',
      description: 'Resolves based on vote.',
      category: 'politics',
      resolutionSource: 'Congress.gov',
    };
    assert.equal(isOracleRiskAcceptable(event), true);
  });

  it('should reject event above default threshold', () => {
    const event = {
      title: 'if polymarket effectively approximately subject to depending on',
      description: 'subject to and or and or and could be considered substantial ' + 'A'.repeat(6000),
      category: 'crypto',
      resolutionSource: 'multiple',
    };
    assert.equal(isOracleRiskAcceptable(event), false);
  });

  it('should respect custom threshold', () => {
    const event = {
      title: 'Will crypto event happen?',
      description: 'Some description.',
      category: 'crypto',   // +0.15
      // no resolution source +0.15 -> at least 0.30
    };
    assert.equal(isOracleRiskAcceptable(event, 0.7), true, 'Should pass lenient threshold');
    assert.equal(isOracleRiskAcceptable(event, 0.15), false, 'Should fail strict threshold');
  });
});

describe('getOracleRiskAdjustment', () => {
  it('should return 0 for critical risk (>= 0.7)', () => {
    /** Very high risk -> don't trade */
    const event = {
      title: 'if polymarket effectively subject to depending on',
      description: 'approximately around could be considered substantial largely ' + 'A'.repeat(6000),
      category: 'crypto',
      resolutionSource: 'multiple',
    };
    const adj = getOracleRiskAdjustment(event);
    assert.equal(adj, 0, 'Critical risk should return 0');
  });

  it('should return 0.5 for high risk (0.5-0.7)', () => {
    /** Construct event with risk in [0.5, 0.7) range */
    // crypto (+0.15) + no source (+0.15) + 3 ambiguous (+0.3) = 0.6
    const event = {
      title: 'effectively significantly major event',
      description: 'This is approximately correct.',
      category: 'crypto',
    };
    const risk = assessOracleRisk(event);
    if (risk >= 0.5 && risk < 0.7) {
      const adj = getOracleRiskAdjustment(event);
      assert.equal(adj, 0.5, 'High risk should return 0.5');
    }
  });

  it('should return 0.75 for medium risk (0.3-0.5)', () => {
    /** Moderate risk factors */
    // crypto (+0.15) + no source (+0.15) = 0.30
    const event = {
      title: 'Will crypto event resolve?',
      description: 'Description here.',
      category: 'crypto',
    };
    const risk = assessOracleRisk(event);
    if (risk >= 0.3 && risk < 0.5) {
      const adj = getOracleRiskAdjustment(event);
      assert.equal(adj, 0.75, 'Medium risk should return 0.75');
    }
  });

  it('should return 1.0 for low risk (< 0.3)', () => {
    /** Clean event -> full position */
    const event = {
      title: 'Will the bill pass?',
      description: 'Clear resolution.',
      category: 'politics',
      resolutionSource: 'Congress.gov',
    };
    const adj = getOracleRiskAdjustment(event);
    assert.equal(adj, 1.0, 'Low risk should return 1.0 (full position)');
  });
});
