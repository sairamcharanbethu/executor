'use strict';
/*
 * Buy and sell flow of executor.js with both brokers mocked (see
 * order-flow-harness.js). Run: node --test test-order-flow.js
 *
 * These tests are about orders: how many are sent, and what for. They
 * deliberately do not pin the exit thresholds or the entry hours.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Harness, settle, networkAttempts } = require('./order-flow-harness');

const SPY_690C = 'SPY   261221C00690000';

function flow(name, env, fn) {
  test(name, async () => {
    const h = new Harness(env);
    try {
      await fn(h);
      assert.deepStrictEqual(h.ib.orderCalls, [], 'no order may go through IB');
      assert.deepStrictEqual(networkAttempts, [], 'nothing may touch the network');
    } catch (e) {
      process.stderr.write(`--- executor log: ${name}\n${h.logs.slice(-40).join('\n')}\n`);
      throw e;
    } finally { await h.close(); }
  });
}

// --- buying ---

flow('buy: a signal sends one limit order for one contract and records the fill', {}, async (h) => {
  await h.boot();
  h.snaptrade.price.BUY_TO_OPEN = 1.98;
  const res = await h.signal({ ask: 2.00 });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(res.body.action, 'live_entry');
  await h.advance(6000);

  assert.deepStrictEqual(h.snaptrade.requests, [{
    accountId: 'fake-account', order_type: 'LIMIT', time_in_force: 'Day',
    limit_price: '2.03', price_effect: 'DEBIT', // ask + default 0.03 slippage
    legs: [{ instrument: { symbol: SPY_690C, instrument_type: 'OPTION' }, action: 'BUY_TO_OPEN', units: 1 }],
  }]);
  const [pos] = h.state().open;
  assert.strictEqual(pos.entryConfirmed, true);
  assert.strictEqual(pos.fillPrice, 1.98);
  assert.strictEqual(pos.fillPriceSource, 'execution_price');
  assert.strictEqual(h.events('live_entry_filled').length, 1);
  const { symbol, right, strike, lastTradeDateOrContractMonth } = h.ib.contracts[0];
  assert.deepStrictEqual({ symbol, right, strike, lastTradeDateOrContractMonth },
    { symbol: 'SPY', right: 'C', strike: 690, lastTradeDateOrContractMonth: '20261221' });
});

flow('buy: a SHORT signal buys a put', {}, async (h) => {
  await h.boot();
  await h.openPosition({ dir: 'SHORT', strike: 680 });
  assert.strictEqual(h.snaptrade.requests.length, 1);
  assert.deepStrictEqual(h.snaptrade.requests[0].legs[0],
    { instrument: { symbol: 'SPY   261221P00680000', instrument_type: 'OPTION' }, action: 'BUY_TO_OPEN', units: 1 });
});

flow('buy: shadow mode sends no order', { LIVE_TRADING: '0' }, async (h) => {
  await h.boot();
  assert.strictEqual((await h.signal()).body.action, 'shadow_entry');
  assert.deepStrictEqual(h.snaptrade.requests, []);
});

flow('buy: a KILL file created while running stops new orders', {}, async (h) => {
  await h.boot();
  fs.writeFileSync(path.join(h.dataDir, 'KILL'), '');
  await h.signal();
  assert.deepStrictEqual(h.snaptrade.requests, []);
});

flow('buy: wrong secret, wrong author, blocked ticker and over-cap premium send no order', { MAX_PREMIUM_USD: '350' }, async (h) => {
  await h.boot();
  assert.strictEqual((await h.signal({ secret: 'wrong' })).code, 401);
  assert.strictEqual((await h.signal({ author: 'stranger' })).body.action, 'ignored');
  assert.strictEqual((await h.signal({ ticker: 'SPX', strike: 6900 })).body.action, 'ignored');
  assert.strictEqual((await h.signal({ bid: 3.50, ask: 3.60 })).body.action, 'skipped');
  assert.deepStrictEqual(h.snaptrade.requests, []);
});

flow('buy: the same message delivered twice at once buys once', {}, async (h) => {
  await h.boot();
  const release = h.snaptrade.holdNext('place');
  const first = h.signal({ id: 'same' });
  const second = await h.signal({ id: 'same' });
  assert.strictEqual(second.body.reason, 'duplicate message id');
  release();
  assert.strictEqual((await first).body.action, 'live_entry');
  assert.strictEqual(h.snaptrade.buys.length, 1);
});

flow('buy: a second signal for a contract whose order is still being placed does not add', {}, async (h) => {
  await h.boot();
  const release = h.snaptrade.holdNext('place');
  const first = h.signal();
  assert.strictEqual((await h.signal()).body.action, 'skipped');
  release();
  await first;
  assert.strictEqual(h.snaptrade.buys.length, 1);
});

flow('buy: a burst of signals cannot exceed MAX_OPEN', { MAX_OPEN: '2' }, async (h) => {
  await h.boot();
  const results = await Promise.all([690, 691, 692].map(strike => h.signal({ strike })));
  assert.deepStrictEqual(results.map(r => r.body.action), ['live_entry', 'live_entry', 'skipped']);
  assert.strictEqual(h.snaptrade.buys.length, 2);
});

flow('buy: timeout after the broker accepted the order adopts it and never buys again', {}, async (h) => {
  await h.boot();
  h.snaptrade.failNext('place', { reached: true });
  await h.signal();
  await h.advance(10000);
  assert.strictEqual(h.snaptrade.buys.length, 1);
  assert.strictEqual(h.state().open[0].entryConfirmed, true);
});

flow('buy: an order that never reached the broker frees the slot without buying again', {}, async (h) => {
  await h.boot();
  h.snaptrade.failNext('place');
  await h.signal();
  await h.advance(60000);
  assert.strictEqual(h.state().open.length, 1, 'slot is held while the outcome is unknown');
  await h.advance(180000);
  assert.deepStrictEqual(h.state().open, []);
  assert.strictEqual(h.snaptrade.requests.length, 1);
});

flow('buy: a rejected order frees the slot and nothing is sold', {}, async (h) => {
  await h.boot();
  h.snaptrade.onOrder.BUY_TO_OPEN = 'REJECTED';
  await h.signal();
  await h.advance(6000);
  assert.deepStrictEqual(h.state().open, []);
  assert.strictEqual(h.snaptrade.requests.length, 1);
});

flow('buy: an unfilled order is cancelled once and nothing is sold', { ENTRY_TTL_SECONDS: '120' }, async (h) => {
  await h.boot();
  h.snaptrade.onOrder.BUY_TO_OPEN = 'PENDING';
  await h.signal();
  await h.advance(100000);
  await h.priceCollapse();
  assert.deepStrictEqual(h.snaptrade.cancels, []);
  await h.advance(60000);
  assert.deepStrictEqual(h.snaptrade.cancels, ['order-1']);
  assert.deepStrictEqual(h.state().open, []);
  assert.strictEqual(h.snaptrade.requests.length, 1);
});

flow('buy: a crash while placing is reconciled on restart, not bought again', {}, async (h) => {
  await h.boot();
  // The broker accepts the order but the process dies before the reply.
  h.snaptrade.holdNext('place');
  h.signal();
  await settle();
  h.snaptrade._place(h.snaptrade.requests[0]);
  await h.crashAndRestart();
  await h.advance(10000);
  assert.strictEqual(h.snaptrade.buys.length, 1);
  assert.strictEqual(h.state().open[0].entryConfirmed, true);
});

// --- selling ---

flow('sell: an exit sends one market order for one contract and scores the trade', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.snaptrade.price.SELL_TO_CLOSE = 1.40;
  await h.priceCollapse();
  await h.advance(30000);

  assert.deepStrictEqual(h.snaptrade.sells, [{
    accountId: 'fake-account', order_type: 'MARKET', time_in_force: 'Day',
    legs: [{ instrument: { symbol: SPY_690C, instrument_type: 'OPTION' }, action: 'SELL_TO_CLOSE', units: 1 }],
  }]);
  assert.deepStrictEqual(h.state().open, []);
  const [exit, ...more] = h.events('live_exit');
  assert.deepStrictEqual(more, []);
  assert.strictEqual(exit.exitPrice, 1.40);
  assert.strictEqual(exit.pnl, -60); // (1.40 - 2.00) * 100
  assert.strictEqual(h.state().days['2026-12-21'].losses, 1);
});

flow('sell: a position still open after its day is sold once, even with no price', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  await h.advance(24 * 3600e3, 3600e3);
  await h.advance(30000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.deepStrictEqual(h.state().open, []);
});

flow('sell: ENTRY_ONLY=1 never sells', { ENTRY_ONLY: '1' }, async (h) => {
  await h.boot();
  await h.openPosition();
  await h.priceCollapse();
  await h.advance(60000);
  assert.deepStrictEqual(h.snaptrade.sells, []);
  assert.strictEqual(h.state().open.length, 1);
});

flow('sell: a position already sold by hand is not sold again', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  await h.advance(6 * 60000, 1000); // past the holdings-lag guard
  h.snaptrade.held.clear();
  await h.priceCollapse();
  await h.advance(30000);
  assert.deepStrictEqual(h.snaptrade.sells, []);
  assert.deepStrictEqual(h.state().open, []);
});

// --- never selling twice ---

// The Dec 22, 2026 bug: the exit first checks holdings, then sells. A 5s
// poll that ran during that check saw an exit with no order id, took it
// for a failed one and started a second exit. Both sold.
flow('double sell (Dec 22 regression): polls during the pre-sell holdings check do not start a second sell', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  const release = h.snaptrade.holdNext('positions');
  await h.priceCollapse();
  assert.deepStrictEqual(h.snaptrade.sells, [], 'exit is waiting on the holdings check');
  assert.strictEqual(h.state().open[0].exitInFlight, true);

  const before = h.snaptrade.calls.positions;
  await h.advance(12000);
  assert.ok(h.snaptrade.calls.positions > before, 'a poll ran inside the window');
  release();
  await h.advance(120000);

  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.strictEqual(h.events('live_exit_trigger').length, 1);
  assert.strictEqual(h.events('live_exit').length, 1);
  assert.deepStrictEqual(h.state().open, []);
});

flow('double sell: polls and price ticks while the sell order is being placed do not sell again', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  const release = h.snaptrade.holdNext('place');
  await h.priceCollapse();
  for (let i = 0; i < 12; i++) { await h.advance(1000); await h.priceCollapse(); }
  release();
  await h.advance(120000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.deepStrictEqual(h.state().open, []);
});

flow('double sell: timeout after the broker accepted the sell adopts it, no second sell', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.snaptrade.onOrder.SELL_TO_CLOSE = 'PENDING';
  h.snaptrade.failNext('place', { reached: true });
  await h.priceCollapse();
  await h.advance(120000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.strictEqual(h.state().open[0].exitOrderId, 'order-2');
  h.snaptrade._fill(h.snaptrade.orders[1]);
  await h.advance(10000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.deepStrictEqual(h.state().open, []);
});

flow('double sell: a market sell resting unfilled is never replaced', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.snaptrade.onOrder.SELL_TO_CLOSE = 'PENDING';
  await h.priceCollapse();
  await h.advance(10 * 60000, 1000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.strictEqual(h.state().open.length, 1);
});

flow('double sell: a duplicate record of the same position cannot sell too', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  const state = h.state();
  state.open.push({ ...state.open[0] });
  h.writeState(state);
  await h.crashAndRestart();
  h.snaptrade.onOrder.SELL_TO_CLOSE = 'PENDING';
  await h.advance(24 * 3600e3, 3600e3); // both copies are past their day
  await h.advance(60000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  h.snaptrade._fill(h.snaptrade.orders[1]);
  await h.advance(120000);
  assert.strictEqual(h.snaptrade.sells.length, 1, 'the leftover copy must not sell after the first one closes');
  assert.deepStrictEqual(h.state().open, []);
});

flow('double sell: a crash after the sell was accepted does not sell again on restart', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.snaptrade.holdNext('place');
  await h.priceCollapse();
  h.snaptrade._place(h.snaptrade.sells[0]);
  await h.crashAndRestart();
  await h.advance(120000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.deepStrictEqual(h.state().open, []);
});

// --- a sell that did not happen is retried ---

flow('retry: a sell that never reached the broker is replaced once, after the grace period', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.snaptrade.failNext('place');
  await h.priceCollapse();
  await h.advance(50000);
  assert.strictEqual(h.snaptrade.sells.length, 1, 'not replaced while the outcome is unknown');
  await h.advance(120000);
  assert.strictEqual(h.snaptrade.sells.length, 2);
  assert.strictEqual(h.snaptrade.orders.filter(o => o.action === 'SELL_TO_CLOSE').length, 1);
  assert.deepStrictEqual(h.state().open, []);
});

flow('retry: a rejected sell is retried and the position closes', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.snaptrade.onOrder.SELL_TO_CLOSE = 'REJECTED';
  await h.priceCollapse();
  h.snaptrade.onOrder.SELL_TO_CLOSE = 'EXECUTED';
  await h.advance(60000);
  assert.deepStrictEqual(h.snaptrade.orders.map(o => o.status), ['EXECUTED', 'REJECTED', 'EXECUTED']);
  assert.deepStrictEqual(h.state().open, []);
});

flow('retry: a crash during the holdings check still sells exactly once after restart', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.snaptrade.holdNext('positions');
  await h.priceCollapse();
  assert.deepStrictEqual(h.snaptrade.sells, []);
  await h.crashAndRestart();
  await h.advance(120000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.deepStrictEqual(h.state().open, []);
});

// --- option prices lost while the connection stays up ---

flow('prices: IB code 1101 (subscriptions lost) requests them again and the stop works', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.ib.bid(2.00);
  h.ib.subs.clear(); // IB dropped the subscription; our socket never closed
  await h.priceCollapse();
  assert.strictEqual(h.snaptrade.sells.length, 0);
  h.ib.api.emit('error', new Error('restored, data lost'), 1101, -1);
  await settle();
  assert.strictEqual(h.ib.subs.size, 1);
  assert.strictEqual(h.snaptrade.sells.length, 0, 'the old quote must not sell');
  await h.priceCollapse();
  assert.strictEqual(h.snaptrade.sells.length, 1);
});

flow('prices: 60s of silence requests them again, once a minute, and the stop works', {}, async (h) => {
  await h.boot();
  await h.openPosition();
  h.ib.bid(2.00);
  h.ib.subs.clear();
  await h.advance(50000);
  assert.strictEqual(h.ib.subs.size, 0);
  await h.advance(20000);
  assert.strictEqual(h.ib.subs.size, 1);
  await h.advance(30000);
  assert.strictEqual(h.events('ib_resubscribe').length, 1);
  await h.priceCollapse();
  assert.strictEqual(h.snaptrade.sells.length, 1);
});
