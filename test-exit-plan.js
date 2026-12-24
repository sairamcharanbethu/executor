'use strict';
/*
 * Optional exits, run through the real executor.js with both brokers
 * mocked (see order-flow-harness.js). Run: node --test test-exit-plan.js
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { Harness, START, settle, networkAttempts } = require('./order-flow-harness');
const { decideUnderlyingExit, parseStopBp } = require('./underlying');

const MIN = 60000;
const OPEN = START - 90 * MIN; // 09:30 ET; the harness starts at 11:00
const bar = (t, c, v = 1000) => ({ t, o: c, h: c, l: c, c, v });
// 09:30 up to and including the bar that is still forming at `now`.
const history = (now, price = 690) => {
  const out = [];
  for (let t = OPEN; t <= now; t += MIN) out.push(bar(t, price));
  return out;
};

function flow(name, env, fn) {
  test(name, async () => {
    const h = new Harness(env);
    try {
      h.ib.barHistory = history(START);
      await h.boot();
      await fn(h);
      assert.deepStrictEqual(h.ib.orderCalls, []);
      assert.deepStrictEqual(networkAttempts, []);
    } catch (e) {
      process.stderr.write(`--- executor log: ${name}\n${h.logs.slice(-30).join('\n')}\n`);
      throw e;
    } finally { await h.close(); }
  });
}
// Close the 11:00 bar at `price`, by starting the 11:01 one.
async function closeBar(h, price, next = price) {
  h.ib.bar(bar(START, price));
  await h.advance(START + MIN + 1000 - Date.now());
  h.ib.bar(bar(START + MIN, next));
  await settle();
}
const reasons = (h) => h.events('live_exit_trigger').map(e => e.reason);
const STOP = { UNDERLYING_STOP_BP: '15' };
const VWAP = { UNDERLYING_VWAP_EXIT: '1' };

flow('off by default: no ETF data requested and an ETF drop does not sell', {}, async (h) => {
  await h.openPosition(); h.ib.bid(2.00);
  await closeBar(h, 600);
  assert.strictEqual(h.ib.barReqs.size, 0);
  assert.strictEqual(h.snaptrade.sells.length, 0);
});

flow('ETF stop: sells a call once, on a completed 1-minute close 0.15% down', STOP, async (h) => {
  await h.openPosition(); h.ib.bid(2.00);
  const [{ contract, args }] = [...h.ib.barReqs.values()];
  assert.deepStrictEqual(contract, { symbol: 'SPY', secType: 'STK', exchange: 'SMART', currency: 'USD' });
  assert.deepStrictEqual(args, ['', '1 D', '1 min', 'TRADES', 1, 2, true]);
  h.ib.bar(bar(START, 680)); await settle(); // still forming: a spike is not a close
  assert.strictEqual(h.snaptrade.sells.length, 0);
  await closeBar(h, 688.9);
  await h.advance(10000);
  assert.strictEqual(h.snaptrade.sells.length, 1);
  assert.deepStrictEqual(reasons(h), ['underlying-stop']);
  assert.strictEqual(h.state().open.length, 0);
});

flow('ETF stop: a smaller move holds, and a put sells on a rise, not a drop', STOP, async (h) => {
  await h.openPosition({ dir: 'SHORT', strike: 680 }); h.ib.bid(2.00);
  await closeBar(h, 685);
  assert.strictEqual(h.snaptrade.sells.length, 0);
  h.ib.bar(bar(START + MIN, 690.9)); await h.advance(MIN); // +0.13%
  h.ib.bar(bar(START + 2 * MIN, 691.1)); await settle();
  assert.strictEqual(h.snaptrade.sells.length, 0);
  await h.advance(MIN); h.ib.bar(bar(START + 3 * MIN, 691.1)); await settle(); // +0.16%
  await h.advance(1000);
  assert.deepStrictEqual(reasons(h), ['underlying-stop']);
});

flow('VWAP exit: sells on a close through VWAP', VWAP, async (h) => {
  await h.openPosition(); h.ib.bid(2.00);
  await closeBar(h, 689.9);
  await h.advance(1000);
  assert.deepStrictEqual(reasons(h), ['vwap-break']);
});

flow('ETF data refused: alerts, never sells on it, and the option stop still works', { ...STOP, ...VWAP }, async (h) => {
  h.ib.barsFail = { code: 162, message: 'no market data permissions' };
  await h.openPosition(); h.ib.bid(2.00);
  await h.advance(70000);
  assert.strictEqual(h.snaptrade.sells.length, 0);
  const [blind] = h.events('underlying_blind');
  assert.match(blind.reason, /no bars; 162 no market data permissions/);
  await h.priceCollapse(); await h.advance(1000);
  assert.deepStrictEqual(reasons(h), ['stop']);
});

flow('ETF data refused at first is retried, then used', STOP, async (h) => {
  h.ib.barsFail = { code: 162, message: 'pacing' };
  await h.openPosition(); h.ib.bid(2.00);
  h.ib.barsFail = null;
  h.ib.barHistory = [...history(START - MIN), bar(START, 688), bar(START + MIN, 688)];
  await h.advance(START + MIN + 1000 - Date.now());
  assert.deepStrictEqual(reasons(h), ['underlying-stop']);
});

flow('frozen ETF bars do not sell', STOP, async (h) => {
  h.ib.barHistory = history(START - 5 * MIN);
  await h.openPosition(); h.ib.bid(2.00);
  h.ib.bar(bar(START - 4 * MIN, 600)); await h.advance(70000);
  assert.strictEqual(h.snaptrade.sells.length, 0);
  assert.strictEqual(h.events('underlying_blind')[0].reason, 'stale bars');
});

flow('IB drops and returns: the ETF stop still works', STOP, async (h) => {
  await h.openPosition(); h.ib.bid(2.00);
  h.ib.barReqs.clear();
  h.ib.api.emit('disconnected'); await settle();
  h.ib.barHistory = [...history(START - MIN), bar(START, 688), bar(START + MIN, 688)];
  await h.advance(START + MIN + 1000 - Date.now());
  assert.deepStrictEqual(reasons(h), ['underlying-stop']);
  assert.strictEqual(h.snaptrade.sells.length, 1);
});

flow('restart with an open trade: the ETF stop still measures from the original entry', STOP, async (h) => {
  await h.openPosition(); h.ib.bid(2.00);
  h.ib.barHistory = [...history(START - MIN), bar(START, 688), bar(START + MIN, 688)];
  await h.advance(START + MIN + 1000 - Date.now());
  await h.crashAndRestart(); await h.advance(6000);
  assert.deepStrictEqual(reasons(h), ['underlying-stop']);
});

flow('time stop: sells a flat trade after the limit, not before', { TIME_STOP_MINUTES: '5' }, async (h) => {
  await h.openPosition();
  for (let i = 0; i < 4; i++) { h.ib.bid(1.95); await h.advance(MIN, 5000); }
  h.ib.bid(1.95); await settle();
  assert.strictEqual(h.snaptrade.sells.length, 0);
  await h.advance(MIN, 5000);
  h.ib.bid(1.95); await h.advance(1000);
  assert.deepStrictEqual(reasons(h), ['time-stop']);
  assert.strictEqual(h.snaptrade.sells.length, 1);
});

flow('ETF bars stop arriving on a live connection: requested again, then used', STOP, async (h) => {
  await h.openPosition(); h.ib.bid(2.00);
  const first = [...h.ib.barReqs.keys()][0];
  h.ib.barHistory = [...history(START - MIN), bar(START, 690), bar(START + MIN, 688), bar(START + 2 * MIN, 688)];
  await h.advance(START + 2 * MIN + 1000 - Date.now()); // silence, no disconnect
  assert.ok(!h.ib.barReqs.has(first), 'the dead request is cancelled');
  assert.deepStrictEqual(reasons(h), ['underlying-stop']);
});

flow('IB code 1101 (subscriptions lost): ETF bars requested again', STOP, async (h) => {
  await h.openPosition(); h.ib.bid(2.00);
  await h.advance(35000);
  const first = [...h.ib.barReqs.keys()][0];
  h.ib.api.emit('error', new Error('restored, data lost'), 1101, -1);
  await h.advance(6000);
  assert.ok([...h.ib.barReqs.keys()].some(id => id > first));
});

flow('late signal: an ETF drop before the fill does not sell at once', { ...STOP, ...VWAP }, async (h) => {
  const at = START; // signal stamped 11:00:00, delivered and filled at 11:01:40
  h.ib.barHistory = [...history(at - MIN), bar(at, 688), bar(at + MIN, 688)];
  await h.advance(100000, 5000);
  const mid = 'entry mid $1.95 (bid 1.90 / ask 2.00) TP ref +50% -> $3.00';
  await h.request('POST', '/signal', { secret: 'test-secret', body: { id: 'late', author: 'SAM', content: `LONG SPY → CALL 690 ${mid}`, timestamp: new Date(at).toISOString() } });
  await h.advance(6000);
  assert.strictEqual(h.state().open[0].entryConfirmed, true);
  assert.strictEqual(h.snaptrade.sells.length, 0);
  h.ib.bar(bar(at + 2 * MIN, 686)); await settle(); // 11:01 closed flat at 688
  assert.strictEqual(h.snaptrade.sells.length, 0);
  await h.advance(at + 3 * MIN + 1000 - Date.now(), 5000);
  h.ib.bar(bar(at + 3 * MIN, 686)); await h.advance(1000); // 11:02 closed 0.29% below the fill
  assert.deepStrictEqual(reasons(h), ['underlying-stop']);
});

test('VWAP rule needs every minute since the open, and the right side at entry', () => {
  const pos = { entryTime: new Date(START).toISOString(), dir: 'LONG', cp: 'CALL', day: '2026-12-21' };
  const now = new Date(START + MIN + 1000);
  const decide = (bars) => decideUnderlyingExit(pos, bars, now, { spotStopBp: 0, vwapExit: true });
  const good = [...history(START - MIN), bar(START, 689)];
  assert.strictEqual(decide(good).exit, 'vwap-break');
  assert.strictEqual(decide(good.slice(1)).blind, 'VWAP bars incomplete');
  assert.strictEqual(decide(good.filter((_, i) => i !== 40)).blind, 'VWAP bars incomplete');
  // Entered below VWAP already: staying below it is not a break.
  assert.strictEqual(decide([...history(START - 2 * MIN), bar(START - MIN, 688), bar(START, 687)]).exit, null);
});

test('UNDERLYING_STOP_BP: a percentage or junk is refused, not used', () => {
  assert.deepStrictEqual(parseStopBp('15'), { bp: 15, error: null });
  for (const v of [undefined, '', '0']) assert.deepStrictEqual(parseStopBp(v), { bp: 0, error: null });
  for (const v of ['0.15', '-15', 'abc', '5000']) { assert.strictEqual(parseStopBp(v).bp, 0); assert.ok(parseStopBp(v).error); }
});
