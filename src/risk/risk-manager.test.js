/**
 * 单元测试: risk-manager.js - 风险评估逻辑
 * 测试重点: 洗盘风险、预言机风险、综合风险评估
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRisk, shouldReject } from './risk-manager.js';

// Mock opportunity 数据（符合实际函数签名）
function mockOpportunity(overrides = {}) {
  return {
    candidate: {
      marketId: 'test-123',
      eventId: 'event-456',
      eventTitle: 'Test Event',
      marketQuestion: 'Will X happen?',
      currentOdds: { yes: 0.90, no: 0.10 },
      marketDynamics: {
        volume24hr: 50000,
        liquidity: 100000,
      },
      liquidity: 100000,
      category: 'politics',
      daysToExpiry: 30,
      ...overrides.candidate,
    },
    analysis: {
      edge: 0.15,
      ...overrides.analysis,
    },
  };
}

describe('evaluateRisk - 风险评估', () => {
  it('should return risk assessment object', () => {
    const opportunity = mockOpportunity();
    const risk = evaluateRisk(opportunity);
    
    assert.ok(risk, '应返回风险评估');
    assert.ok(typeof risk.oracleRisk === 'number', 'oracleRisk 应为数字');
    assert.ok(typeof risk.washRisk === 'number', 'washRisk 应为数字');
  });

  it('should calculate higher slippage for larger positions', () => {
    const opportunity = mockOpportunity();
    
    const smallPos = evaluateRisk(opportunity, { positionSize: 10 });
    const largePos = evaluateRisk(opportunity, { positionSize: 1000 });
    
    assert.ok(largePos.slippage >= smallPos.slippage, 
      '大仓位应有更高滑点');
  });

  it('should handle missing market dynamics', () => {
    const opportunity = mockOpportunity({
      candidate: { marketDynamics: undefined, liquidity: undefined }
    });
    
    // 不应抛错
    const risk = evaluateRisk(opportunity);
    assert.ok(risk !== null, '应处理缺失数据');
  });
});

describe('shouldReject - 风险拒绝决策', () => {
  const defaultLimits = {
    maxWashRisk: 0.6,
    maxOracleRisk: 0.7,
    maxSlippage: 0.05,
    minNetEdge: 0.03,
  };

  it('should reject when wash risk exceeds threshold', () => {
    const risk = { washRisk: 0.8, oracleRisk: 0.2, slippage: 0.01, netEdge: 0.10 };
    
    const rejection = shouldReject(risk, defaultLimits);
    
    assert.equal(rejection.reject, true, '高洗盘风险应拒绝');
  });

  it('should reject when oracle risk exceeds threshold', () => {
    const risk = { washRisk: 0.2, oracleRisk: 0.9, slippage: 0.01, netEdge: 0.10 };
    
    const rejection = shouldReject(risk, defaultLimits);
    
    assert.equal(rejection.reject, true, '高预言机风险应拒绝');
  });

  it('should accept when all risks are below thresholds', () => {
    const risk = { washRisk: 0.3, oracleRisk: 0.4, slippage: 0.01, netEdge: 0.10 };
    
    const rejection = shouldReject(risk, defaultLimits);
    
    assert.equal(rejection.reject, false, '低风险应接受');
  });
});

describe('Risk Components', () => {
  it('should include all risk components in result', () => {
    const opportunity = mockOpportunity();
    const risk = evaluateRisk(opportunity);
    
    assert.ok('oracleRisk' in risk, '应包含 oracleRisk');
    assert.ok('washRisk' in risk, '应包含 washRisk');
    assert.ok('slippage' in risk, '应包含 slippage');
    assert.ok('netEdge' in risk, '应包含 netEdge');
  });
});
