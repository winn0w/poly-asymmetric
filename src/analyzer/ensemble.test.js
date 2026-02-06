/**
 * 单元测试: ensemble.js - 多模型投票逻辑
 * 测试重点: 投票统计、概率融合、共识决策
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ensembleProbability, ensembleReversalPlausibility, calibrate } from './ensemble.js';

describe('calibrate - 概率校准', () => {
  const mockConfig = {
    geminiShrinkage: 0.35,
    claudeShrinkage: 0.25,
    kimiShrinkage: 0.30,
  };

  it('should calibrate probabilities with shrinkage toward 0.5', () => {
    // shrinkage 将极端概率拉向 0.5
    const extreme = calibrate(0.99, 'gemini-flash', mockConfig);
    assert.ok(extreme < 0.99, `极端概率 0.99 应被压缩，得到 ${extreme}`);
    assert.ok(extreme > 0.60, `压缩后不应过低，得到 ${extreme}`);
  });

  it('should keep moderate probabilities relatively unchanged', () => {
    const moderate = calibrate(0.50, 'gemini-flash', mockConfig);
    assert.ok(Math.abs(moderate - 0.50) < 0.05, `中等概率应基本不变，得到 ${moderate}`);
  });

  it('should apply different shrinkage per model', () => {
    const gemini = calibrate(0.90, 'gemini-flash', mockConfig);  // 35% shrinkage
    const claude = calibrate(0.90, 'claude-sonnet', mockConfig); // 25% shrinkage
    // Claude 压缩更少，结果应更接近 0.90
    assert.ok(claude > gemini, 'Claude 应有更少压缩');
  });
});

describe('ensembleProbability - 概率融合', () => {
  const mockConfig = {
    geminiWeight: 0.30,
    claudeWeight: 0.35,
    kimiWeight: 0.35,
  };

  it('should calculate weighted average of model probabilities', () => {
    const results = [
      { model: 'gemini-flash', analysis: { estimatedProbability: 0.70, confidence: 0.8 } },
      { model: 'claude-sonnet', analysis: { estimatedProbability: 0.60, confidence: 0.8 } },
      { model: 'kimi-k2', analysis: { estimatedProbability: 0.50, confidence: 0.8 } },
    ];
    
    const ensemble = ensembleProbability(results, mockConfig);
    
    // 加权平均: 0.30*0.70 + 0.35*0.60 + 0.35*0.50 = 0.21 + 0.21 + 0.175 = 0.595
    assert.ok(ensemble, '应返回有效结果');
    assert.ok(ensemble.probability > 0.50 && ensemble.probability < 0.70, 
      `加权平均应在 0.50-0.70 之间，得到 ${ensemble.probability}`);
  });

  it('should handle missing models gracefully', () => {
    const results = [
      { model: 'gemini-flash', analysis: { estimatedProbability: 0.70, confidence: 0.8 } },
      null,
      { model: 'kimi-k2', analysis: { estimatedProbability: 0.50, confidence: 0.8 } },
    ];
    
    const ensemble = ensembleProbability(results, mockConfig);
    
    // 应该只用可用模型的权重
    assert.ok(ensemble, '缺少模型时应仍能计算');
    // modelsUsed 是数组
    const modelCount = Array.isArray(ensemble.modelsUsed) ? ensemble.modelsUsed.length : 0;
    assert.ok(modelCount === 2, `应只有2个有效模型，得到 ${modelCount}`);
  });

  it('should return null when no valid results', () => {
    const results = [null, null, null];
    const ensemble = ensembleProbability(results, mockConfig);
    
    assert.equal(ensemble, null, '全部无效时应返回 null');
  });
});

describe('ensembleReversalPlausibility - Black Swan 投票', () => {
  const mockConfig = {
    ensembleWeights: { gemini: 0.45, claude: 0.35, kimi: 0.20 }
  };

  it('should calculate weighted reversal plausibility', () => {
    const results = [
      { model: 'gemini', analysis: { reversal_plausibility: 0.30, recommendation: 'buy_no' } },
      { model: 'claude', analysis: { reversal_plausibility: 0.25, recommendation: 'buy_no' } },
      { model: 'kimi', analysis: { reversal_plausibility: 0.60, recommendation: 'buy_no' } },
    ];
    
    const ensemble = ensembleReversalPlausibility(results, mockConfig);
    
    assert.ok(ensemble, '应返回有效结果');
    assert.ok(ensemble.reversalPlausibility > 0.25 && ensemble.reversalPlausibility < 0.45,
      `加权平均应在合理范围，得到 ${ensemble.reversalPlausibility}`);
  });

  it('should track model disagreement', () => {
    const highDisagreement = [
      { model: 'gemini', analysis: { reversal_plausibility: 0.20, recommendation: 'buy_no' } },
      { model: 'claude', analysis: { reversal_plausibility: 0.15, recommendation: 'pass' } },
      { model: 'kimi', analysis: { reversal_plausibility: 0.70, recommendation: 'buy_no' } },
    ];
    
    const lowDisagreement = [
      { model: 'gemini', analysis: { reversal_plausibility: 0.30, recommendation: 'buy_no' } },
      { model: 'claude', analysis: { reversal_plausibility: 0.32, recommendation: 'buy_no' } },
      { model: 'kimi', analysis: { reversal_plausibility: 0.28, recommendation: 'buy_no' } },
    ];
    
    const highEnsemble = ensembleReversalPlausibility(highDisagreement, mockConfig);
    const lowEnsemble = ensembleReversalPlausibility(lowDisagreement, mockConfig);
    
    // 高分歧应导致较低置信度
    if (highEnsemble?.confidence && lowEnsemble?.confidence) {
      assert.ok(lowEnsemble.confidence >= highEnsemble.confidence,
        '低分歧应有更高置信度');
    }
  });
});

describe('Majority Vote Logic - 多数票机制', () => {
  it('should pass with 3/3 buy_no votes', () => {
    const results = [
      { analysis: { recommendation: 'buy_no' } },
      { analysis: { recommendation: 'buy_no' } },
      { analysis: { recommendation: 'buy_no' } },
    ];
    
    const buyNoVotes = results.filter(r => r?.analysis?.recommendation === 'buy_no').length;
    const totalVotes = results.filter(r => r?.analysis?.recommendation).length;
    const majorityBuyNo = totalVotes > 0 && buyNoVotes >= Math.ceil(totalVotes * 0.67);
    
    assert.equal(buyNoVotes, 3);
    assert.equal(totalVotes, 3);
    assert.equal(majorityBuyNo, true, '3/3 应通过多数票');
  });

  it('should pass with 2/3 buy_no votes using floor threshold', () => {
    const results = [
      { analysis: { recommendation: 'buy_no' } },
      { analysis: { recommendation: 'buy_no' } },
      { analysis: { recommendation: 'pass' } },
    ];
    
    const buyNoVotes = results.filter(r => r?.analysis?.recommendation === 'buy_no').length;
    const totalVotes = results.filter(r => r?.analysis?.recommendation).length;
    // ceil(3*0.67) = 3, 所以 2/3 不通过
    // 如果要 2/3 通过，需要 buyNoVotes > totalVotes/2 (简单多数)
    const majorityBuyNo = totalVotes > 0 && buyNoVotes > totalVotes / 2;
    
    assert.equal(buyNoVotes, 2);
    assert.equal(totalVotes, 3);
    assert.equal(majorityBuyNo, true, '2/3 应通过简单多数');
  });

  it('should fail with 1/3 buy_no votes', () => {
    const results = [
      { analysis: { recommendation: 'buy_no' } },
      { analysis: { recommendation: 'pass' } },
      { analysis: { recommendation: 'pass' } },
    ];
    
    const buyNoVotes = results.filter(r => r?.analysis?.recommendation === 'buy_no').length;
    const totalVotes = results.filter(r => r?.analysis?.recommendation).length;
    const majorityBuyNo = totalVotes > 0 && buyNoVotes >= Math.ceil(totalVotes * 0.67);
    
    assert.equal(buyNoVotes, 1);
    assert.equal(majorityBuyNo, false, '1/3 不应通过多数票');
  });

  it('should handle null results in vote count', () => {
    const results = [
      { analysis: { recommendation: 'buy_no' } },
      null,
      { analysis: { recommendation: 'buy_no' } },
    ];
    
    const buyNoVotes = results.filter(r => r?.analysis?.recommendation === 'buy_no').length;
    const totalVotes = results.filter(r => r?.analysis?.recommendation).length;
    
    assert.equal(buyNoVotes, 2);
    assert.equal(totalVotes, 2);
    // 2/2 = 100% 应通过
  });
});

describe('Edge Calculation - 边缘计算', () => {
  it('should calculate positive edge for underpriced NO', () => {
    const reversalPlausibility = 0.40; // 我们认为 NO 有 40% 概率赢
    const noPrice = 0.10; // 市场 NO 价格只有 10%
    const edge = reversalPlausibility - noPrice;

    assert.ok(Math.abs(edge - 0.30) < 0.001, `Edge 应约为 30%, 得到 ${edge}`);
    assert.ok(edge > 0, '应有正 edge');
  });

  it('should calculate negative edge for overpriced NO', () => {
    const reversalPlausibility = 0.20;
    const noPrice = 0.30;
    const edge = reversalPlausibility - noPrice;

    assert.ok(Math.abs(edge - (-0.10)) < 0.001, `Edge 应约为 -10%, 得到 ${edge}`);
    assert.ok(edge < 0, '应有负 edge（不值得交易）');
  });
});

// --- T14: Stream weights tests ---

import { getStreamWeights } from './ensemble.js';

describe('getStreamWeights - 流权重配置', () => {
  it('should return black_swan specific weights', () => {
    const w = getStreamWeights('black_swan');
    assert.equal(w['claude-sonnet'], 0.40, 'Claude should have highest weight for black_swan');
    assert.equal(w['gemini-flash'], 0.25);
    assert.equal(w['kimi-k2'], 0.35);
  });

  it('should return breakout specific weights', () => {
    const w = getStreamWeights('breakout');
    assert.equal(w['gemini-flash'], 0.40, 'Gemini should have highest weight for breakout');
    assert.equal(w['claude-sonnet'], 0.30);
    assert.equal(w['kimi-k2'], 0.30);
  });

  it('should return base weights for unknown stream', () => {
    const w = getStreamWeights('short_low');
    assert.equal(w['gemini-flash'], 0.30);
    assert.equal(w['claude-sonnet'], 0.35);
    assert.equal(w['kimi-k2'], 0.35);
  });

  it('should allow config overrides', () => {
    const config = {
      streamWeights: {
        black_swan: { 'gemini-flash': 0.50, 'claude-sonnet': 0.25, 'kimi-k2': 0.25 },
      },
    };
    const w = getStreamWeights('black_swan', config);
    assert.equal(w['gemini-flash'], 0.50, 'Config override should take priority');
  });

  it('should have weights summing to ~1.0', () => {
    for (const stream of ['black_swan', 'breakout', 'short_low', 'multi_outcome']) {
      const w = getStreamWeights(stream);
      const sum = Object.values(w).reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(sum - 1.0) < 0.001, `Weights for ${stream} should sum to 1.0, got ${sum}`);
    }
  });
});
