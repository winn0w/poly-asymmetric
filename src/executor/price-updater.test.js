/**
 * Unit tests for price-updater.js
 * Tests the calculateUnrealizedPnl function for buy_yes and buy_no positions.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import priceUpdater from './price-updater.js';

const { calculateUnrealizedPnl } = priceUpdater;

describe('calculateUnrealizedPnl', () => {
  it('should calculate positive PnL for buy_yes when price rises', () => {
    const trade = { side: 'buy_yes', entry_price: '0.30', quantity: '100' };
    const currentPrice = { yes: 0.50, no: 0.50 };
    const result = calculateUnrealizedPnl(trade, currentPrice);

    assert.equal(result.currentPrice, 0.50);
    // (0.50 - 0.30) * 100 = 20.0
    assert.ok(Math.abs(result.unrealizedPnl - 20.0) < 0.001,
      `Expected ~20.0, got ${result.unrealizedPnl}`);
    // (0.50 - 0.30) / 0.30 = 0.6667
    assert.ok(Math.abs(result.unrealizedPnlPct - 0.6667) < 0.01,
      `Expected ~0.667, got ${result.unrealizedPnlPct}`);
  });

  it('should calculate negative PnL for buy_yes when price drops', () => {
    const trade = { side: 'buy_yes', entry_price: '0.30', quantity: '100' };
    const currentPrice = { yes: 0.20, no: 0.80 };
    const result = calculateUnrealizedPnl(trade, currentPrice);

    assert.equal(result.currentPrice, 0.20);
    // (0.20 - 0.30) * 100 = -10.0
    assert.ok(Math.abs(result.unrealizedPnl - (-10.0)) < 0.001,
      `Expected ~-10.0, got ${result.unrealizedPnl}`);
    assert.ok(result.unrealizedPnlPct < 0, 'PnL % should be negative');
  });

  it('should calculate positive PnL for buy_no when NO price rises', () => {
    const trade = { side: 'buy_no', entry_price: '0.80', quantity: '50' };
    const currentPrice = { yes: 0.10, no: 0.90 };
    const result = calculateUnrealizedPnl(trade, currentPrice);

    assert.equal(result.currentPrice, 0.90);
    // (0.90 - 0.80) * 50 = 5.0
    assert.ok(Math.abs(result.unrealizedPnl - 5.0) < 0.001,
      `Expected ~5.0, got ${result.unrealizedPnl}`);
    assert.ok(result.unrealizedPnlPct > 0, 'PnL % should be positive');
  });

  it('should calculate negative PnL for buy_no when NO price drops', () => {
    const trade = { side: 'buy_no', entry_price: '0.80', quantity: '50' };
    const currentPrice = { yes: 0.95, no: 0.05 };
    const result = calculateUnrealizedPnl(trade, currentPrice);

    assert.equal(result.currentPrice, 0.05);
    // (0.05 - 0.80) * 50 = -37.5
    assert.ok(Math.abs(result.unrealizedPnl - (-37.5)) < 0.001,
      `Expected ~-37.5, got ${result.unrealizedPnl}`);
    assert.ok(result.unrealizedPnlPct < 0, 'PnL % should be negative');
  });

  it('should return zero PnL for unknown side', () => {
    const trade = { side: 'sell_yes', entry_price: '0.50', quantity: '100' };
    const currentPrice = { yes: 0.60, no: 0.40 };
    const result = calculateUnrealizedPnl(trade, currentPrice);

    assert.equal(result.currentPrice, null);
    assert.equal(result.unrealizedPnl, 0);
    assert.equal(result.unrealizedPnlPct, 0);
  });

  it('should derive quantity from cost when quantity is missing', () => {
    // quantity not provided, cost = 30 -> quantity = 30 / 0.30 = 100
    const trade = { side: 'buy_yes', entry_price: '0.30', cost: '30' };
    const currentPrice = { yes: 0.50, no: 0.50 };
    const result = calculateUnrealizedPnl(trade, currentPrice);

    // (0.50 - 0.30) * 100 = 20
    assert.ok(Math.abs(result.unrealizedPnl - 20.0) < 0.001,
      `Expected ~20.0, got ${result.unrealizedPnl}`);
  });

  it('should handle breakeven (current price == entry price)', () => {
    const trade = { side: 'buy_yes', entry_price: '0.50', quantity: '100' };
    const currentPrice = { yes: 0.50, no: 0.50 };
    const result = calculateUnrealizedPnl(trade, currentPrice);

    assert.equal(result.unrealizedPnl, 0);
    assert.equal(result.unrealizedPnlPct, 0);
  });
});
