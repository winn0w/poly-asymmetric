/**
 * Unit tests for exit-manager.js
 * Tests exit trigger conditions: take profit, stop loss, time exit, edge erosion
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkExit, EXIT_CONFIG } from './exit-manager.js';

// Helper to create mock trade
function mockTrade(overrides = {}) {
  return {
    id: 1,
    market_id: 'test-market',
    side: 'buy_yes',
    entry_price: 0.50,
    quantity: 100,
    cost: 50,
    strategy_type: 'black_swan',
    opened_at: new Date(Date.now() - 3600000).toISOString(), // 1 hour ago
    event_end_date: new Date(Date.now() + 86400000 * 7).toISOString(), // 7 days from now
    ...overrides
  };
}

describe('checkExit - Take Profit', () => {
  it('should trigger take profit when threshold reached for black_swan', () => {
    // black_swan threshold is 30%
    const trade = mockTrade({
      side: 'buy_yes',
      entry_price: 0.30,
      quantity: 100,
      cost: 30,
      strategy_type: 'black_swan'
    });
    
    // Price moved to 0.60 = captured 30/70 = 42.8% of max profit
    const result = checkExit(trade, 0.60);
    
    assert.equal(result.shouldExit, true, 'Should trigger exit');
    assert.ok(result.reason.includes('TAKE_PROFIT'), 'Reason should be take profit');
  });

  it('should NOT trigger take profit below threshold', () => {
    const trade = mockTrade({
      side: 'buy_yes',
      entry_price: 0.30,
      quantity: 100,
      cost: 30,
      strategy_type: 'black_swan'
    });
    
    // Price moved to 0.40 = captured 10/70 = 14.3% of max profit
    const result = checkExit(trade, 0.40);
    
    assert.equal(result.shouldExit, false, 'Should not trigger exit');
  });

  it('should use correct threshold per strategy', () => {
    // short_low has 70% threshold
    const trade = mockTrade({
      side: 'buy_no',
      entry_price: 0.10, // NO price
      quantity: 100,
      cost: 10,
      strategy_type: 'short_low'
    });
    
    // YES price dropped to 0.20 means NO price = 0.80
    // Profit captured = (0.80 - 0.10) / (1 - 0.10) = 0.70 / 0.90 = 77.7%
    const result = checkExit(trade, 0.20);
    
    assert.equal(result.shouldExit, true, 'Should trigger at 70% for short_low');
    assert.ok(result.reason.includes('TAKE_PROFIT'));
  });
});

describe('checkExit - Stop Loss', () => {
  it('should trigger stop loss when threshold breached', () => {
    const trade = mockTrade({
      side: 'buy_yes',
      entry_price: 0.50,
      quantity: 100,
      cost: 50,
      strategy_type: 'black_swan' // 25% stop loss
    });
    
    // Price dropped to 0.30 = -$20 loss = -40% 
    const result = checkExit(trade, 0.30);
    
    assert.equal(result.shouldExit, true, 'Should trigger stop loss');
    assert.ok(result.reason.includes('STOP_LOSS'), 'Reason should be stop loss');
    assert.equal(result.urgency, 'high', 'Stop loss should be high urgency');
  });

  it('should NOT trigger stop loss above threshold', () => {
    const trade = mockTrade({
      side: 'buy_yes',
      entry_price: 0.50,
      quantity: 100,
      cost: 50,
      strategy_type: 'black_swan' // 25% stop loss
    });
    
    // Price dropped to 0.45 = -$5 loss = -10%
    const result = checkExit(trade, 0.45);
    
    assert.equal(result.shouldExit, false, 'Should not trigger stop loss');
  });

  it('should use tighter stop loss for negrisk_arb', () => {
    // negrisk_arb has 2.5% stop loss - very tight
    const trade = mockTrade({
      side: 'buy_yes',
      entry_price: 0.50,
      quantity: 100,
      cost: 50,
      strategy_type: 'negrisk_arb'
    });
    
    // Price dropped to 0.485 = -$1.5 loss = -3%
    const result = checkExit(trade, 0.485);
    
    assert.equal(result.shouldExit, true, 'Should trigger tight stop loss');
  });
});

describe('checkExit - buy_no positions', () => {
  it('should calculate P&L correctly for buy_no', () => {
    const trade = mockTrade({
      side: 'buy_no',
      entry_price: 0.10, // Bought NO at 10 cents
      quantity: 100,
      cost: 10,
      strategy_type: 'short_low'
    });
    
    // YES price is 0.95 means NO price = 0.05
    // Current value = 0.05 * 100 = $5
    // Loss = $5 - $10 = -$5 = -50%
    const result = checkExit(trade, 0.95);
    
    // -50% loss exceeds 20% stop loss for short_low
    assert.equal(result.shouldExit, true);
    assert.ok(result.reason.includes('STOP_LOSS'));
  });

  it('should show profit when YES price drops for buy_no', () => {
    const trade = mockTrade({
      side: 'buy_no',
      entry_price: 0.10, // Bought NO at 10 cents
      quantity: 100,
      cost: 10,
      strategy_type: 'short_low'
    });
    
    // YES price is 0.20 means NO price = 0.80
    // Current value = 0.80 * 100 = $80
    // Profit = $80 - $10 = $70 = 700%!
    const result = checkExit(trade, 0.20);
    
    // Should trigger take profit at 70%
    assert.equal(result.shouldExit, true);
    assert.ok(result.reason.includes('TAKE_PROFIT'));
  });
});

describe('checkExit - Edge cases', () => {
  it('should handle missing strategy type gracefully', () => {
    const trade = mockTrade({ strategy_type: undefined });
    const result = checkExit(trade, 0.50);
    
    // Should use default thresholds
    assert.ok(typeof result.shouldExit === 'boolean');
  });

  it('should return details in result', () => {
    const trade = mockTrade();
    const result = checkExit(trade, 0.55);
    
    assert.ok(result.details);
    assert.ok('unrealizedPnl' in result.details);
    assert.ok('currentPrice' in result.details);
    assert.ok('entryPrice' in result.details);
  });

  it('should prioritize stop loss over other exits (higher urgency)', () => {
    // Create a trade that might hit multiple conditions
    const trade = mockTrade({
      entry_price: 0.50,
      cost: 50,
      quantity: 100,
      strategy_type: 'breakout',
      opened_at: new Date(Date.now() - 3600000 * 10).toISOString() // 10 hours ago (past 4h limit)
    });
    
    // Price crashed - should trigger stop loss first due to higher urgency
    const result = checkExit(trade, 0.30);
    
    assert.equal(result.shouldExit, true);
    // Stop loss has higher urgency than time exit
    assert.ok(result.reason.includes('STOP_LOSS') || result.urgency === 'high');
  });
});

describe('EXIT_CONFIG validation', () => {
  it('should have all required strategies configured', () => {
    const strategies = ['negrisk_arb', 'black_swan', 'multi_outcome', 'short_low', 'breakout'];
    
    for (const strategy of strategies) {
      assert.ok(EXIT_CONFIG.takeProfit[strategy] !== undefined, 
        `takeProfit missing for ${strategy}`);
      assert.ok(EXIT_CONFIG.stopLoss[strategy] !== undefined, 
        `stopLoss missing for ${strategy}`);
      assert.ok(EXIT_CONFIG.minEdge[strategy] !== undefined, 
        `minEdge missing for ${strategy}`);
    }
  });

  it('should have sensible threshold values', () => {
    for (const [strategy, threshold] of Object.entries(EXIT_CONFIG.takeProfit)) {
      assert.ok(threshold > 0 && threshold <= 1, 
        `takeProfit ${strategy}=${threshold} should be in (0,1]`);
    }
    
    for (const [strategy, threshold] of Object.entries(EXIT_CONFIG.stopLoss)) {
      assert.ok(threshold > 0 && threshold <= 1, 
        `stopLoss ${strategy}=${threshold} should be in (0,1]`);
    }
  });
});
