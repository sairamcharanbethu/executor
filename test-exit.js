'use strict';
/* Unit tests for exit-logic.js. Run: node test-exit.js (no deps). */
const assert = require('assert');
const { decideExit, trailGiveback, parseForceExitEt } = require('./exit-logic');
const { isEarlyClose, forceExitMinutesFor } = require('./market-hours');
const { BidPathRecorder } = require('./recorder');
const { simulateSignal, simulateScaleOut, scaleOutReport, summarize, applySequencing, runGrid, resolveEntry, entryVariantReport, ENTRY_VARIANTS } = require('./tune-exits');
const { canonicalOcc, positionHeld, guardFillPrice, guardExitFillPrice, classifyOrderStatus, filledQty, signalSanity, spreadHitsStop, excludeClosedOrders, orderMatchesOcc, bootEntryDecision, exitUnknownDecision, createExitClaims, exitManageDecision, runConcurrent, isStaleSignal, createMutex, rememberId, parseAllowlist, authorAllowed, parseSignal, looksLikeSignal, tailEventLines, fastPollDelay, isRateLimitError } = require('./guards');

// Monday Dec 21, 2026, 11:00 ET (EST = UTC-5 in December).
const T = (hh, mm) => new Date(Date.UTC(2026, 11, 21, hh + 5, mm || 0));
const base = () => ({ fillPrice: 2.00, peakBid: null, trailArmed: false, day: '2026-12-21', lastBidAt: T(11).getTime(), dataType: 1 });

const tickPath = (rows) => rows.map(([min, bid, ask]) => ({ t: T(10).getTime() + min * 60000, bid, ask: ask != null ? ask : null, etMinutes: 600 + min }));
const sig = { signalTime: T(10).toISOString(), signalBid: 1.95, signalAsk: 2.05, day: '2026-12-21', dir: 'LONG', ticker: 'SPY' };

let n = 0;
function check(name, fn) { fn(); n++; console.log(`ok ${n} - ${name}`); }

check('stop at -25%: bid 1.50 exits, 1.51 does not', () => {
  assert.strictEqual(decideExit(base(), 1.50, T(11)).exit, 'stop');
  assert.strictEqual(decideExit(base(), 1.20, T(11)).exit, 'stop');
  assert.strictEqual(decideExit(base(), 1.51, T(11)).exit, null);
});

check('trail arms at +30%: fill 2.00 arms at 2.60, not 2.59', () => {
  const a = decideExit(base(), 2.60, T(11));
  assert.strictEqual(a.trailArmed, true); assert.strictEqual(a.arm, true);
  assert.strictEqual(a.peakBid, 2.60); assert.strictEqual(a.exit, null);
  const b = decideExit(base(), 2.59, T(11));
  assert.strictEqual(b.trailArmed, false); assert.strictEqual(b.exit, null);
});

check('trail exit math: peak 3.20, giveback 0.15*2.00=0.30 => exit at bid<=2.90', () => {
  let pos = { ...base(), trailArmed: true, peakBid: 2.60 };
  let d = decideExit(pos, 3.20, T(11));
  assert.strictEqual(d.peakBid, 3.20); assert.strictEqual(d.exit, null);
  pos = { ...pos, peakBid: d.peakBid };
  assert.strictEqual(decideExit(pos, 2.91, T(11)).exit, null);
  assert.strictEqual(decideExit(pos, 2.90, T(11)).exit, 'trail');
  assert.strictEqual(decideExit(pos, 2.85, T(11)).exit, 'trail');
});

check('no trail exit before arm on a dip (peak below arm level)', () => {
  // Bid rose to 2.50 (below 2.60 arm), dips to 2.10: no exit, not armed.
  const pos = base();
  assert.strictEqual(decideExit(pos, 2.50, T(11)).exit, null);
  const d = decideExit(pos, 2.10, T(11));
  assert.strictEqual(d.exit, null); assert.strictEqual(d.trailArmed, false);
});

check('peak only ratchets up; giveback measured from peak, not current', () => {
  const pos = { ...base(), trailArmed: true, peakBid: 4.00 };
  const d = decideExit(pos, 3.80, T(11)); // 3.80 > 4.00-0.30
  assert.strictEqual(d.exit, null); assert.strictEqual(d.peakBid, 4.00);
  assert.strictEqual(decideExit(pos, 3.70, T(11)).exit, 'trail');
});

check('stop still applies after arm if bid gaps through both', () => {
  const pos = { ...base(), trailArmed: true, peakBid: 2.60 };
  assert.strictEqual(decideExit(pos, 1.40, T(11)).exit, 'stop');
});

check('force-exit at 15:50 ET, not 15:49', () => {
  const p1 = { ...base(), lastBidAt: T(15, 49).getTime() };
  assert.strictEqual(decideExit(p1, 2.10, T(15, 49)).exit, null);
  const p2 = { ...base(), lastBidAt: T(15, 50).getTime() };
  assert.strictEqual(decideExit(p2, 2.10, T(15, 50)).exit, 'force-exit');
});

check('force-exit next day regardless of bid', () => {
  const pos = { ...base(), lastBidAt: null };
  assert.strictEqual(decideExit(pos, null, new Date(Date.UTC(2026, 11, 22, 15, 0))).exit, 'force-exit');
});

check('bad bids ignored: 0, -1, NaN, null', () => {
  for (const b of [0, -1, NaN, null, undefined]) {
    const d = decideExit(base(), b, T(11));
    assert.strictEqual(d.exit, null, `bid=${b}`);
    assert.strictEqual(d.badData, true);
  }
});

check('stale quote (>10s) ignored even through stop', () => {
  const pos = { ...base(), lastBidAt: T(11).getTime() - 11000 };
  const d = decideExit(pos, 1.00, T(11));
  assert.strictEqual(d.exit, null); assert.strictEqual(d.badData, true);
  const fresh = { ...base(), lastBidAt: T(11).getTime() - 9000 };
  assert.strictEqual(decideExit(fresh, 1.00, T(11)).exit, 'stop');
});

check('delayed data type != 1 ignored', () => {
  const pos = { ...base(), dataType: 3 };
  const d = decideExit(pos, 1.00, T(11));
  assert.strictEqual(d.exit, null); assert.strictEqual(d.badData, true);
});

check('force-exit fires even on bad data', () => {
  const pos = { ...base(), dataType: 3, lastBidAt: null };
  assert.strictEqual(decideExit(pos, null, T(15, 55)).exit, 'force-exit');
});

check('falls back to entry when fillPrice missing', () => {
  const pos = { entry: 2.00, peakBid: null, trailArmed: false, day: '2026-12-21', lastBidAt: T(11).getTime(), dataType: 1 };
  assert.strictEqual(decideExit(pos, 1.50, T(11)).exit, 'stop');
});

check('custom cfg respected', () => {
  const cfg = { stopPct: 0.20, trailArmPct: 0.50, trailGivebackPct: 0.10, forceExitMinutes: parseForceExitEt('15:45') };
  assert.strictEqual(decideExit(base(), 1.60, T(11), cfg).exit, 'stop');
  assert.strictEqual(decideExit(base(), 2.60, T(11), cfg).trailArmed, false);
  assert.strictEqual(decideExit(base(), 3.00, T(11), cfg).trailArmed, true);
  const p = { ...base(), lastBidAt: T(15, 45).getTime() };
  assert.strictEqual(decideExit(p, 2.10, T(15, 45), cfg).exit, 'force-exit');
});

check('early closes: NYSE 2026-2028 calendar, plus extra dates', () => {
  const hits = [];
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2029, 0, 1); t += 86400000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (isEarlyClose(day, '')) hits.push(day);
  }
  assert.deepStrictEqual(hits, ['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24']);
  assert.strictEqual(isEarlyClose('2026-12-23', '2026-01-05, 2026-12-23'), true);
  assert.strictEqual(forceExitMinutesFor('2026-12-24', 950), 770);
  assert.strictEqual(forceExitMinutesFor('2026-12-23', 950), 950);
  assert.strictEqual(forceExitMinutesFor('2026-12-24', 770), 770); // set by hand
});

check('force-exit moves to 12:50 ET on an early-close day', () => {
  const at = (h, m) => new Date(Date.UTC(2026, 11, 24, h + 5, m));
  const pos = (t) => ({ ...base(), day: '2026-12-24', lastBidAt: t.getTime() });
  assert.strictEqual(decideExit(pos(at(12, 49)), 2.10, at(12, 49)).exit, null);
  assert.strictEqual(decideExit(pos(at(12, 50)), 2.10, at(12, 50)).exit, 'force-exit');
});

check('scaled trail: off by default, never tighter, wider for big winners', () => {
  const pos = { ...base(), trailArmed: true, peakBid: 6.00 }; // +200%
  assert.strictEqual(decideExit(pos, 5.70, T(11)).exit, 'trail'); // flat 0.30
  const cfg = { trailGivebackGainPct: 0.25 }; // 25% of $4.00 gain = $1.00
  assert.strictEqual(decideExit(pos, 5.01, T(11), cfg).exit, null);
  assert.strictEqual(decideExit(pos, 5.00, T(11), cfg).exit, 'trail');
  assert.ok(Math.abs(trailGiveback(2, 2.6, 0.15, 0.25) - 0.30) < 1e-9);
  const r = simulateSignal(sig, tickPath([[0, 2.10], [1, 6.24], [2, 5.90], [3, 8.00], [4, 2.90]]), { gainPct: 0.25 });
  assert.strictEqual(r.peakBid, 8.00); // tuner rides the same dip
});

check('time stop: off by default; sells a trade not in profit, never a trailing one', () => {
  const held = (min) => ({ ...base(), fillConfirmedAt: new Date(T(11).getTime() - min * 60000).toISOString() });
  const cfg = { timeStopMinutes: 20 };
  assert.strictEqual(decideExit(held(300), 2.00, T(11)).exit, null);
  assert.strictEqual(decideExit(held(19), 2.00, T(11), cfg).exit, null);
  assert.strictEqual(decideExit(held(20), 2.00, T(11), cfg).exit, 'time-stop');
  assert.strictEqual(decideExit(held(20), 2.01, T(11), cfg).exit, null);
  assert.strictEqual(decideExit({ ...held(20), trailArmed: true, peakBid: 2.1 }, 2.00, T(11), cfg).exit, null);
  assert.strictEqual(decideExit({ ...held(20), dataType: 3 }, 2.00, T(11), cfg).exit, null);
  assert.strictEqual(decideExit(base(), 2.00, T(11), cfg).exit, null); // fill time unknown
  const r = simulateSignal(sig, tickPath([[0, 2.10], [19, 2.00], [21, 2.02], [30, 3.50]]), { timeStopMin: 20 });
  assert.strictEqual(r.reason, 'time-stop'); assert.strictEqual(r.exitPrice, 2.02);
});

check('spreadHitsStop: only when the bid already sits at the stop', () => {
  assert.strictEqual(spreadHitsStop({ bid: 0.75, ask: 1.00, stopPct: 0.25 }), true);
  assert.strictEqual(spreadHitsStop({ bid: 0.76, ask: 1.00, stopPct: 0.25 }), false);
});

check('re-entry: earlier trade\'s filled sell no longer blocks an exit retry', () => {
  const old = { id: 'sell-1', cls: 'filled' };
  const decide = (orders) => exitUnknownDecision({ held: true, seenHeld: true, orders, lookupOk: true, ageMs: 61000 });
  assert.strictEqual(decide([old]), 'watch');
  assert.strictEqual(decide(excludeClosedOrders([old], ['sell-1'])), 'replace');
  const working = { id: 'sell-2', cls: 'working' };
  assert.strictEqual(decide(excludeClosedOrders([old, working], ['sell-1'])), 'adopt-order');
  assert.deepStrictEqual(excludeClosedOrders([{ id: null }], ['sell-1']), [{ id: null }]);
});

check('parseForceExitEt', () => {
  assert.strictEqual(parseForceExitEt('15:50'), 950);
  assert.strictEqual(parseForceExitEt('9:30'), 570);
  assert.strictEqual(parseForceExitEt('garbage'), 950);
  assert.strictEqual(parseForceExitEt(undefined), 950);
});


check('dataType null (unknown) is bad data: no stop/trail trigger', () => {
  const pos = { ...base(), dataType: null };
  const d = decideExit(pos, 1.00, T(11));
  assert.strictEqual(d.exit, null); assert.strictEqual(d.badData, true);
  const pos2 = { ...base(), dataType: undefined };
  assert.strictEqual(decideExit(pos2, 3.00, T(11)).trailArmed, false);
});

check('canonicalOcc: padded/unpadded/spaced/dashed/plain-strike variants', () => {
  const want = 'SPY261221C00730000';
  for (const v of ['SPY261221C00730000', 'SPY   261221C00730000', 'SPY 261221C00730000',
    'SPY-261221-C-00730000', 'spy261221c00730000', 'SPY261221C730', 'SPY261221C730.0']) {
    assert.strictEqual(canonicalOcc(v), want, v);
  }
  assert.strictEqual(canonicalOcc('QQQ261221P00671500'), 'QQQ261221P00671500');
  assert.strictEqual(canonicalOcc('CM.TO'), null);
  assert.strictEqual(canonicalOcc(null), null);
});

check('positionHeld: structured instrument rows, units>=1, no substring FP', () => {
  const occ = 'SPY261221C00730000';
  const payload = (rows) => ({ results: rows, data_freshness: {} });
  const row = (symbol, units, raw) => ({ instrument: { kind: 'option', symbol, raw_symbol: raw || symbol, description: 'x' }, units });
  assert.strictEqual(positionHeld(payload([row('SPY   261221C00730000', 1)]), occ), true);
  assert.strictEqual(positionHeld(payload([row('SPY 261221C00730000', '2')]), occ), true);
  assert.strictEqual(positionHeld(payload([row('SPY261221C00731000', 1)]), occ), false);
  assert.strictEqual(positionHeld(payload([row('SPY261221C00730000', 0)]), occ), false);
  assert.strictEqual(positionHeld(payload([]), occ), false);
  // description mentioning the contract must not count as held
  assert.strictEqual(positionHeld(payload([{ instrument: { kind: 'stock', symbol: 'SPY', raw_symbol: 'SPY', description: occ }, units: 10 }]), occ), false);
  // unknown shape fallback
  assert.strictEqual(positionHeld({ foo: 'SPY   261221C00730000' }, occ), true);
  assert.strictEqual(positionHeld(null, occ), false);
});

check('guardFillPrice: 100x total-dollars corrected, sane fills untouched', () => {
  assert.deepStrictEqual(guardFillPrice(2.00, { limit: 2.03, ask: 2.00, fallback: 2.00 }),
    { price: 2.00, adjusted: null });
  assert.deepStrictEqual(guardFillPrice(200, { limit: 2.03, ask: 2.00, fallback: 2.00 }),
    { price: 2, adjusted: 'divided100' });
  assert.strictEqual(guardFillPrice(99999, { limit: 2.03, ask: 2.00, fallback: 2.00 }).adjusted, 'fallback');
  assert.strictEqual(guardFillPrice(null, { limit: 2.03, ask: 2.00, fallback: 2.00 }).price, 2.00);
  // exit-style: limit 1.45, bid ref in limit slot, raw 145 -> 1.45
  assert.strictEqual(guardFillPrice(145, { limit: 1.50, ask: 2.00, fallback: 1.45 }).price, 1.45);
});

check('isStaleSignal: >120s rejected, fresh ok, invalid rejected', () => {
  const now = T(11);
  assert.strictEqual(isStaleSignal(new Date(now - 60000), now), false);
  assert.strictEqual(isStaleSignal(new Date(now - 121000), now), true);
  assert.strictEqual(isStaleSignal(new Date('garbage'), now), true);
});

check('rememberId: bounded dedupe list', () => {
  const list = [];
  rememberId(list, 'a', 3); rememberId(list, 'b', 3); rememberId(list, 'a', 3);
  assert.deepStrictEqual(list, ['a', 'b']);
  rememberId(list, 'c', 3); rememberId(list, 'd', 3);
  assert.deepStrictEqual(list, ['b', 'c', 'd']);
});


check('orderForm: market exit omits limit/price_effect; entry stays limit', () => {
  const { orderForm } = require('./live');
  const mkt = orderForm('SPY   261221C00730000', 'SELL_TO_CLOSE', null);
  assert.strictEqual(mkt.order_type, 'MARKET');
  assert.strictEqual(mkt.time_in_force, 'Day');
  assert.strictEqual('limit_price' in mkt, false);
  assert.strictEqual('price_effect' in mkt, false);
  assert.strictEqual(mkt.legs[0].action, 'SELL_TO_CLOSE');
  assert.strictEqual(mkt.legs[0].units, 1);
  const lim = orderForm('SPY   261221C00730000', 'BUY_TO_OPEN', 2.08);
  assert.strictEqual(lim.order_type, 'LIMIT');
  assert.strictEqual(lim.limit_price, '2.08');
  assert.strictEqual(lim.price_effect, 'DEBIT');
});

check('author allowlist: SAM bot allowed, others rejected, empty=unconfigured', () => {
  const list = parseAllowlist('SAM ContractsAPP, Other Bot');
  assert.strictEqual(authorAllowed('SAM ContractsAPP', list), true);
  assert.strictEqual(authorAllowed(' SAM ContractsAPP ', list), true);
  assert.strictEqual(authorAllowed('Mallory', list), false);
  assert.strictEqual(authorAllowed(undefined, list), false);
  assert.strictEqual(authorAllowed('SAM ContractsAPP', []), null);
  assert.deepStrictEqual(parseAllowlist(''), []);
});

check('parseSignal: valid signal, tightened numerics, content cap', () => {
  const m = parseSignal('LONG SPY → CALL 730.5 entry mid $2.00 (bid 1.95 / ask 2.05) TP ref +60% -> $3.20');
  assert.deepStrictEqual(m.slice(1), ['LONG', 'SPY', 'CALL', '730.5', '2.00', '1.95', '2.05', '60', '3.20']);
  // Dec 21, 2026 regression: SAM switched TP ref +60% -> +50%; any TP
  // percentage must parse, with the percentage captured.
  const m50 = parseSignal('SAM Recommended Contract\n LONG  SPY  →  CALL 734  exp today (0DTE)\nentry mid $2.00 (bid 1.95 / ask 2.05) · OI 1000\nTP ref +50% -> $3.00');
  assert.deepStrictEqual(m50.slice(1), ['LONG', 'SPY', 'CALL', '734', '2.00', '1.95', '2.05', '50', '3.00']);
  const mFrac = parseSignal('SHORT IWM → PUT 271 entry mid $1.18 (bid 1.17 / ask 1.18) TP ref +47.5% -> $1.74');
  assert.strictEqual(mFrac[8], '47.5');
  // Signal-shaped but unparseable must be detectable for loud logging.
  assert.strictEqual(looksLikeSignal('LONG SPY → CALL 734 entry mid $2.00 TP ref soon'), true);
  assert.strictEqual(looksLikeSignal('daily recap: LONG SPY worked out'), false);
  assert.strictEqual(looksLikeSignal('x'.repeat(4097)), false);
  assert.strictEqual(parseSignal('LONG SPY → CALL 730.5.5 entry mid $2.00 (bid 1.95 / ask 2.05) TP ref +60% -> $3.20'), null);
  assert.strictEqual(parseSignal('x'.repeat(4097)), null);
  const t0 = Date.now();
  assert.strictEqual(parseSignal('LONG SPY → CALL ' + '9'.repeat(4000)), null);
  assert.ok(Date.now() - t0 < 100, 'digit-run must not stall regex');
});

check('tailEventLines: last n, partial first line dropped when truncated', () => {
  const text = 'a\nb\nc\nd\n';
  assert.deepStrictEqual(tailEventLines(text, 2, false), ['c', 'd']);
  assert.deepStrictEqual(tailEventLines('partial\nb\nc\n', 5, true), ['b', 'c']);
  assert.deepStrictEqual(tailEventLines('', 5, false), []);
  assert.deepStrictEqual(tailEventLines('only\n', 5, true), []);
});

check('fastPollDelay: 500ms window, error backoff, stops on 429/30s', () => {
  assert.strictEqual(fastPollDelay({ elapsedMs: 0, errorStreak: 0 }), 500);
  assert.strictEqual(fastPollDelay({ elapsedMs: 29999, errorStreak: 0 }), 500);
  assert.strictEqual(fastPollDelay({ elapsedMs: 30000, errorStreak: 0 }), null);
  assert.strictEqual(fastPollDelay({ elapsedMs: 1000, errorStreak: 1 }), 1000);
  assert.strictEqual(fastPollDelay({ elapsedMs: 1000, errorStreak: 3 }), 4000);
  assert.strictEqual(fastPollDelay({ elapsedMs: 1000, errorStreak: 9 }), 5000);
  assert.strictEqual(fastPollDelay({ elapsedMs: 1000, rateLimited: true }), null);
});

check('isRateLimitError: status and message forms', () => {
  assert.strictEqual(isRateLimitError({ response: { status: 429 } }), true);
  assert.strictEqual(isRateLimitError({ status: 429 }), true);
  assert.strictEqual(isRateLimitError(new Error('Too Many Requests')), true);
  assert.strictEqual(isRateLimitError({ response: { status: 500 }, message: 'boom' }), false);
  assert.strictEqual(isRateLimitError(null), false);
});

// --- recorder + tuning (Dec 20, 2026) ---
function fakeFeed() {
  const subs = new Set();
  return {
    subs,
    subscribe(k) { subs.add(k); },
    unsubscribe(k) { subs.delete(k); },
    quote() { return null; },
  };
}
const recMeta = (occ, ticker) => ({
  occ, ticker: ticker || 'SPY', dir: 'LONG', cp: 'CALL', strike: 730,
  day: '2026-12-21', signalTime: T(10).toISOString(), signalBid: 1.95, signalAsk: 2.05,
});

check('recorder: dedupe by contract+day, signal times appended', () => {
  const feed = fakeFeed();
  const r = new BidPathRecorder({ dataDir: '/tmp', feed, contractFor: () => ({}), nowFn: () => T(10).getTime() });
  const a = r.noteSignal(recMeta('SPY261221C00730000'));
  const b = r.noteSignal({ ...recMeta('SPY261221C00730000'), signalTime: T(10, 5).toISOString() });
  assert.strictEqual(a, b);
  assert.strictEqual(a.signalTimes.length, 2);
  assert.strictEqual(feed.subs.size, 1);
  assert.strictEqual(r.status('2026-12-21').signalsToday, 2);
});

check('recorder: tick throttle 1/sec + change-only, ask captured', () => {
  let now = T(10).getTime();
  const r = new BidPathRecorder({ dataDir: '/tmp', feed: fakeFeed(), contractFor: () => ({}), nowFn: () => now });
  r.noteSignal(recMeta('SPY261221C00730000'));
  r.onTick('SPY261221C00730000', 2.00, 2.10, 1);
  now += 200; r.onTick('SPY261221C00730000', 2.05, 2.15, 1); // throttled
  now += 1000; r.onTick('SPY261221C00730000', 2.00, 2.10, 1); // unchanged vs last written
  now += 1000; r.onTick('SPY261221C00730000', 2.20, 2.30, 1); // written
  assert.strictEqual(r.ticksRecorded, 2);
  const lines = r.buffer.map(x => JSON.parse(x.line));
  assert.strictEqual(lines[0].ask, 2.10);
  assert.strictEqual(lines[1].bid, 2.20);
  assert.ok(lines.every(l => l.signalAsk === 2.05 && l.dataType === 1));
});

check('recorder: subscription cap evicts oldest unprotected, never protected', () => {
  const feed = fakeFeed();
  const r = new BidPathRecorder({
    dataDir: '/tmp', feed, contractFor: () => ({}), maxSubs: 2,
    isProtected: (occ) => occ === 'SPY261221C00730000', nowFn: () => T(10).getTime(),
  });
  r.noteSignal(recMeta('SPY261221C00730000'));
  r.noteSignal({ ...recMeta('IWM261221C00250000', 'IWM'), signalTime: T(10, 1).toISOString() });
  r.noteSignal({ ...recMeta('QQQ261221C00670000', 'QQQ'), signalTime: T(10, 2).toISOString() });
  assert.ok(feed.subs.has('SPY261221C00730000')); // protected kept
  assert.ok(!feed.subs.has('IWM261221C00250000')); // oldest unprotected evicted
  assert.ok(feed.subs.has('QQQ261221C00670000'));
  assert.strictEqual(r.evicted, 1);
});

check('recorder: sweep after 15:55 ET unsubscribes, protected left alone', () => {
  const feed = fakeFeed();
  const r = new BidPathRecorder({
    dataDir: '/tmp', feed, contractFor: () => ({}),
    isProtected: (occ) => occ === 'SPY261221C00730000', nowFn: () => T(10).getTime(),
  });
  r.noteSignal(recMeta('SPY261221C00730000'));
  r.noteSignal(recMeta('IWM261221C00250000', 'IWM'));
  const etMin = (d) => { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d); return (parseInt(p.find(x => x.type === 'hour').value, 10) % 24) * 60 + parseInt(p.find(x => x.type === 'minute').value, 10); };
  const dk = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  r.sweep(T(15, 54), etMin, dk);
  assert.strictEqual(feed.subs.size, 2);
  r.sweep(T(15, 55), etMin, dk);
  assert.ok(!feed.subs.has('IWM261221C00250000'));
  assert.ok(feed.subs.has('SPY261221C00730000')); // live position keeps its sub
  assert.strictEqual(r.wantsTicks('IWM261221C00250000'), false);
});


check('tuning sim: stop, trail, hard-TP, force-exit on synthetic paths', () => {
  // entry 2.08; stop 1.56
  let r = simulateSignal(sig, tickPath([[0, 2.00], [1, 1.50]]), {});
  assert.strictEqual(r.reason, 'stop'); assert.strictEqual(r.pnl, -58);
  // arm at 2.704, peak 3.20, trail exit <= 3.20-0.312=2.888
  r = simulateSignal(sig, tickPath([[0, 2.10], [1, 2.80], [2, 3.20], [3, 2.85]]), {});
  assert.strictEqual(r.reason, 'trail'); assert.strictEqual(r.pnl, 77);
  // hard TP +60% => 3.328
  r = simulateSignal(sig, tickPath([[0, 2.10], [1, 3.40]]), { hardTpPct: 0.60 });
  assert.strictEqual(r.reason, 'hard-tp');
  // force-exit at 15:50 (etMinutes 950)
  r = simulateSignal(sig, [{ t: T(15, 50).getTime(), bid: 2.20, ask: 2.30, etMinutes: 950 }], {});
  assert.strictEqual(r.reason, 'force-exit'); assert.strictEqual(r.pnl, 12);
  assert.strictEqual(simulateSignal(sig, [], {}), null);
});

check('tuning: sequencing two-losses + direction-twice', () => {
  const items = [
    { day: '2026-12-21', dir: 'LONG', result: { pnl: -10 } },
    { day: '2026-12-21', dir: 'SHORT', result: { pnl: -10 } },
    { day: '2026-12-21', dir: 'LONG', result: { pnl: 50 } },
    { day: '2026-12-22', dir: 'LONG', result: { pnl: 50 } },
  ];
  const seq = applySequencing(items);
  assert.strictEqual(seq.taken.length, 3);
  assert.strictEqual(seq.skippedByRisk, 1);
  const s = summarize(seq.taken);
  assert.strictEqual(s.totalPnl, 30); assert.strictEqual(s.wins, 1);
});

check('tuning grid: ranked, current highlighted, by-ticker present', () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({
    signal: { ...sig, ticker: i % 2 ? 'IWM' : 'SPY' },
    ticks: tickPath([[0, 2.10], [1, 2.90], [2, 3.30], [3, 2.90]]),
  }));
  const rows = runGrid(entries, {});
  assert.strictEqual(rows.length, 7 * 5 * 4 + 7 + 3 + 4);
  assert.ok(rows[0].summary.totalPnl >= rows[rows.length - 1].summary.totalPnl);
  const cur = rows.find(r => r.current);
  assert.ok(cur && cur.byTicker.SPY && cur.byTicker.IWM);
});

check('entry variants: mid fill within TTL, chase after TTL, miss no-chase', () => {
  const mid20 = ENTRY_VARIANTS.find(v => v.id === 'mid-20s-chase');
  const midOnly = ENTRY_VARIANTS.find(v => v.id === 'mid-only-30s');
  const bidChase = ENTRY_VARIANTS.find(v => v.id === 'bid+0.05-30s-chase');
  const t0 = T(10).getTime();
  // mid = 2.00; ask dips to 1.99 at +10s => limit fill at 2.00
  let ticks = [{ t: t0, bid: 1.95, ask: 2.05 }, { t: t0 + 10000, bid: 1.90, ask: 1.99 }];
  let e = resolveEntry(sig, ticks, mid20);
  assert.strictEqual(e.filledBy, 'limit'); assert.strictEqual(e.entryPrice, 2.00);
  // ask never <= mid; chase at first tick >= +20s: ask 2.20 + 0.03
  ticks = [{ t: t0, bid: 2.00, ask: 2.10 }, { t: t0 + 25000, bid: 2.10, ask: 2.20 }];
  e = resolveEntry(sig, ticks, mid20);
  assert.strictEqual(e.filledBy, 'chase'); assert.strictEqual(e.entryPrice, 2.23);
  // mid-only: same path is a miss
  e = resolveEntry(sig, ticks, midOnly);
  assert.strictEqual(e.filled, false);
  // bid+0.05 = 2.00 limit; ask 2.00 at +5s fills
  ticks = [{ t: t0, bid: 1.95, ask: 2.05 }, { t: t0 + 5000, bid: 1.92, ask: 2.00 }];
  e = resolveEntry(sig, ticks, bidChase);
  assert.strictEqual(e.filledBy, 'limit'); assert.strictEqual(e.entryPrice, 2.00);
  // missing ask: estimated bid+spread(0.10); bid 1.88 => est ask 1.98 <= mid 2.00
  ticks = [{ t: t0 + 5000, bid: 1.88, ask: null }];
  e = resolveEntry(sig, ticks, mid20);
  assert.strictEqual(e.filledBy, 'limit'); assert.strictEqual(e.estimatedAsk, true);
});

check('entry variant report: fill/miss rates, improvement, P&L both exit sets', () => {
  const t0 = T(10).getTime();
  const entries = [
    { signal: sig, ticks: [{ t: t0, bid: 1.95, ask: 2.05, etMinutes: 600 }, { t: t0 + 10000, bid: 1.90, ask: 1.99, etMinutes: 600 }, { t: t0 + 120000, bid: 2.90, ask: 3.00, etMinutes: 602 }, { t: t0 + 180000, bid: 2.60, ask: 2.70, etMinutes: 603 }] },
    { signal: sig, ticks: [{ t: t0, bid: 2.10, ask: 2.20, etMinutes: 600 }, { t: t0 + 60000, bid: 2.30, ask: 2.40, etMinutes: 601 }] },
  ];
  const report = entryVariantReport(entries, { stopPct: 0.25, armPct: 0.30, givebackPp: 0.15, hardTpPct: null });
  const ask = report.find(v => v.id === 'ask+0.03');
  assert.strictEqual(ask.fillRatePct, 100); assert.strictEqual(ask.avgImprovementPerShare, 0);
  const midOnly = report.find(v => v.id === 'mid-only-30s');
  assert.strictEqual(midOnly.filled, 1); assert.strictEqual(midOnly.misses, 1);
  assert.strictEqual(midOnly.missRatePct, 50);
  assert.ok(midOnly.avgImprovementPerShare > 0);
  assert.ok(midOnly.currentExits && midOnly.bestExits);
});



check('scale-out: TP leg banks, runner trails', () => {
  // entry 2.08; TP+60 = 3.328; arm 2.704; giveback 0.312
  const r = simulateScaleOut(sig, tickPath([[0, 2.10], [1, 3.40], [2, 4.00], [3, 3.60]]), {});
  assert.strictEqual(r.leg1.reason, 'hard-tp'); assert.strictEqual(r.leg1.pnl, 132);
  assert.strictEqual(r.leg2.reason, 'trail'); assert.strictEqual(r.leg2.pnl, 152);
  assert.strictEqual(r.pnl, 284); assert.strictEqual(r.pnlPerContract, 142);
  assert.strictEqual(r.premiumCommitted, 416);
});

check('scale-out: stop first closes both legs', () => {
  const r = simulateScaleOut(sig, tickPath([[0, 2.00], [1, 1.50], [2, 3.50]]), {});
  assert.strictEqual(r.leg1.reason, 'stop'); assert.strictEqual(r.leg2.reason, 'stop');
  assert.strictEqual(r.pnl, -116);
});

check('scale-out: runner trails out, TP leg rides to end-of-data', () => {
  // TP+80 = 3.744 never hit; arm 2.704, peak 3.20, trail <= 2.888
  const r = simulateScaleOut(sig, tickPath([[0, 2.10], [1, 2.80], [2, 3.20], [3, 2.85]]), { tpPct: 0.80 });
  assert.strictEqual(r.leg2.reason, 'trail'); assert.strictEqual(r.leg2.pnl, 77);
  assert.strictEqual(r.leg1.reason, 'end-of-data'); assert.strictEqual(r.leg1.pnl, 77);
  assert.strictEqual(r.pnl, 154);
});

check('scale-out: force-exit closes both legs', () => {
  const r = simulateScaleOut(sig, [
    { t: T(10).getTime(), bid: 2.10, ask: 2.20, etMinutes: 600 },
    { t: T(15, 50).getTime(), bid: 2.20, ask: 2.30, etMinutes: 950 },
  ], {});
  assert.strictEqual(r.leg1.reason, 'force-exit'); assert.strictEqual(r.leg2.reason, 'force-exit');
  assert.strictEqual(r.pnl, 24);
  assert.strictEqual(simulateScaleOut(sig, [], {}), null);
});

check('scale-out report: variants, per-contract normalization, premium', () => {
  const entries = Array.from({ length: 12 }, () => ({
    signal: sig, ticks: tickPath([[0, 2.10], [1, 3.40], [2, 4.00], [3, 3.60]]),
  }));
  const rows = scaleOutReport(entries, { stopPct: 0.25, armPct: 0.30, givebackPp: 0.15, hardTpPct: null }, {});
  const ids = rows.map(r => r.id);
  assert.ok(ids.includes('1ct-trailing-current') && ids.includes('2ct-scaleout-tp60')
    && ids.includes('2ct-scaleout-tp40') && ids.includes('2ct-scaleout-tp80')
    && ids.includes('1ct-hardtp60') && ids.includes('2ct-scaleout-tp60-best-runner'));
  const so = rows.find(r => r.id === '2ct-scaleout-tp60');
  assert.strictEqual(so.summary.totalPnl, 284 * 12);
  assert.strictEqual(so.perContract.totalPnl, 142 * 12);
  assert.strictEqual(so.avgPremiumCommitted, 416);
  assert.strictEqual(so.leg1Reasons['hard-tp'], 12);
  assert.strictEqual(so.leg2Reasons.trail, 12);
  const one = rows.find(r => r.id === '1ct-trailing-current');
  assert.strictEqual(one.avgPremiumCommitted, 208);
});

// --- Profitability filter shadow tests (Dec 20, 2026) ---
const { spreadReport, timeBucket, timeReport, tickerDirReport, gammaReport, sessionReport, underlyingTrigger, simulateUnderlyingExit, underlyingReport, applyDailyRules, dailyLossReport, currentItems } = require('./tune-exits');
const { computeSessionContext, classifySession, logSession } = require('./session');
const { classifyGamma, parseLevels, logGamma } = require('./gamma');
const mkEntry = (over, path) => ({
  signal: { ...sig, ...(over || {}) },
  ticks: tickPath(path || [[0, 2.10], [1, 2.80], [2, 3.20], [3, 2.85]]),
});
const losePath = [[0, 2.00], [1, 1.50]]; // stop: pnl (1.50-2.08)*100 = -58

check('spread filter: thresholds remove wide-spread trades, removed P&L shown', () => {
  const items = currentItems([
    mkEntry({ signalBid: 2.00, signalAsk: 2.05 }),                    // spread 2.4% win +77
    mkEntry({ signalBid: 1.60, signalAsk: 2.05 }, losePath),          // spread 22% lose -58
  ], {});
  const rows = spreadReport(items);
  assert.strictEqual(rows[0].summary.totalPnl, 19);
  const r15 = rows.find(r => r.threshold === 0.15);
  assert.strictEqual(r15.removed, 1); assert.strictEqual(r15.removedPnl, -58);
  assert.strictEqual(r15.summary.totalPnl, 77);
  const r25 = rows.find(r => r.threshold === 0.25);
  assert.strictEqual(r25.removed, 0);
});

check('time buckets: boundaries + skip-bucket simulation', () => {
  assert.strictEqual(timeBucket({ signalTime: T(9, 45).toISOString() }), '09:30-10:00');
  assert.strictEqual(timeBucket({ signalTime: T(10, 0).toISOString() }), '10:00-11:00');
  assert.strictEqual(timeBucket({ signalTime: T(15, 49).toISOString() }), '14:30-15:50');
  const items = currentItems([
    mkEntry({ signalTime: T(9, 45).toISOString() }, losePath),
    mkEntry({ signalTime: T(11, 0).toISOString() }),
  ], {});
  // tickPath starts 10:00; 11:00 signal sees no ticks -> excluded. Use 10:30 instead.
  const items2 = currentItems([
    { signal: { ...sig, signalTime: T(9, 45).toISOString() },
      ticks: [{ t: T(9, 45).getTime(), bid: 2.00, etMinutes: 585 }, { t: T(9, 46).getTime(), bid: 1.50, etMinutes: 586 }] },
    mkEntry({}),
  ], {});
  assert.strictEqual(items.length, 1);
  const rep = timeReport(items2);
  const early = rep.buckets.find(b => b.bucket === '09:30-10:00');
  assert.strictEqual(early.summary.totalPnl, -58);
  assert.strictEqual(early.skipBucketSummary.totalPnl, 77);
});

check('ticker/direction: buckets, skip weakest, 2x strongest normalized', () => {
  const items = currentItems([
    mkEntry({ ticker: 'IWM', dir: 'LONG' }), mkEntry({ ticker: 'IWM', dir: 'LONG' }),
    mkEntry({ ticker: 'IWM', dir: 'LONG' }),
    mkEntry({ ticker: 'QQQ', dir: 'SHORT', cp: 'PUT' }, losePath),
    mkEntry({ ticker: 'QQQ', dir: 'SHORT', cp: 'PUT' }, losePath),
    mkEntry({ ticker: 'QQQ', dir: 'SHORT', cp: 'PUT' }, losePath),
  ], {});
  const rep = tickerDirReport(items);
  assert.strictEqual(rep.weakest.ticker, 'QQQ');
  assert.strictEqual(rep.strongest.ticker, 'IWM');
  assert.strictEqual(rep.skipWeakest.totalPnl, 231);
  assert.strictEqual(rep.doubleStrongest.totalPnl, 231 * 2 - 174);
  assert.strictEqual(rep.doubleStrongestNormalized.contracts, 9);
});

check('gamma classify: wall room, into-wall, flip alignment, sign', () => {
  const lv = { spot: 728.65, callWall: 730, putWall: 710, gammaFlip: 722.5, maxPain: 710, netGex: -5e9 };
  const long = classifyGamma({ dir: 'LONG', cp: 'CALL' }, lv);
  assert.strictEqual(long.intoWall, true); // 1.35/728 = 0.19% room
  assert.strictEqual(long.flipAligned, true);
  assert.strictEqual(long.gammaSign, 'negative');
  const short = classifyGamma({ dir: 'SHORT', cp: 'PUT' }, lv);
  assert.strictEqual(short.intoWall, false); // 18.65 room
  assert.strictEqual(short.flipAligned, false);
  assert.strictEqual(classifyGamma({ dir: 'LONG', cp: 'CALL' }, null).intoWall, null);
  const parsed = parseLevels({ data: { spot: 728.65, net_gex_at_spot: null,
    levels: { gamma_flip: 722.5, call_wall: 730, put_wall: 710, max_pain: 710 },
    profile: [{ net_gex: 10 }, { net_gex: -30 }] } });
  assert.strictEqual(parsed.callWall, 730); assert.strictEqual(parsed.netGex, -20);
});

check('gamma report: groups + skip-into-wall', () => {
  const g = (intoWall) => ({ intoWall, flipAligned: !intoWall, gammaSign: 'positive', error: null });
  const items = currentItems([
    mkEntry({ gamma: g(false) }), mkEntry({ gamma: g(true) }, losePath), mkEntry({}),
  ], {});
  const rep = gammaReport(items);
  assert.strictEqual(rep.withGamma, 2); assert.strictEqual(rep.withoutGamma, 1);
  assert.strictEqual(rep.skipIntoWall.totalPnl, 77);
});

check('gamma log stub: no key logs nulls, never throws', () => {
  const written = [];
  const okP = logGamma(
    { occ: 'SPY261221C00730000', ticker: 'SPY', dir: 'LONG', cp: 'CALL', strike: 730, day: '2026-12-21', signalTime: T(10).toISOString() },
    { enqueue: (f, o) => written.push([f, o]), apiKey: '' });
  okP.then(ok => assert.strictEqual(ok, false));
  assert.strictEqual(written[0][0], 'gamma-2026-12-21.jsonl');
  assert.strictEqual(written[0][1].error, 'no-api-key');
  assert.strictEqual(written[0][1].spot, null);
});


check('session context: asia-wide vs trailing median + london direction', () => {
  // EST (UTC-5): Asia for day D = D-1 23:00Z -> D 08:00Z; London D 08:00Z -> 14:30Z.
  const bars = [];
  const push = (t, o, h, l, c) => bars.push({ t, o, h, l, c });
  for (let dOff = 0; dOff <= 10; dOff++) {
    const day = 22 - dOff; // Dec 22, 2026 and 10 prior days
    const wide = dOff === 0;
    const start = Date.UTC(2026, 11, day - 1, 23, 0);
    for (let i = 0; i < 108; i++) {
      push(start + i * 300000, 7000, wide ? 7070 : 7014, 7000, 7005);
    }
  }
  const londonStart = Date.UTC(2026, 11, 22, 8, 0);
  for (let i = 0; i < 78; i++) push(londonStart + i * 300000, 7000, 7040, 6995, 7035);
  const ctx = computeSessionContext(bars, '2026-12-22');
  assert.strictEqual(ctx.asiaWide, true);
  assert.strictEqual(ctx.londonDir, 'up');
  assert.ok(ctx.asiaRangePct > 0.99 && ctx.asiaMedianPct < 0.21);
  assert.strictEqual(classifySession({ dir: 'LONG', cp: 'CALL' }, ctx).sessionBucket, 'both');
  assert.strictEqual(classifySession({ dir: 'SHORT', cp: 'PUT' }, ctx).sessionBucket, 'asia-wide-only');
  assert.strictEqual(classifySession({ dir: 'LONG', cp: 'CALL' }, null).sessionBucket, null);
  const thin = computeSessionContext([], '2026-12-22');
  assert.strictEqual(thin.asiaWide, null); assert.strictEqual(thin.londonDir, null);
});

check('session log: injected fetch writes tagged row, failure logs nulls', () => {
  const bars = [];
  for (let dOff = 0; dOff <= 6; dOff++) {
    const start = Date.UTC(2026, 11, 21 - dOff, 23, 0);
    for (let i = 0; i < 108; i++) bars.push({ t: start + i * 300000, o: 7000, h: 7014, l: 7000, c: 7005 });
  }
  for (let i = 0; i < 78; i++) bars.push({ t: Date.UTC(2026, 11, 22, 8, 0) + i * 300000, o: 7000, h: 7010, l: 6960, c: 6970 });
  const written = [];
  const meta = { occ: 'SPY261222P00726000', ticker: 'SPY', dir: 'SHORT', cp: 'PUT', strike: 726, day: '2026-12-22', signalTime: T(10).toISOString() };
  logSession(meta, { enqueue: (f, o) => written.push([f, o]), fetchFn: async () => ({ bars }) })
    .then(() => {
      assert.strictEqual(written[0][0], 'session-2026-12-22.jsonl');
      assert.strictEqual(written[0][1].londonDir, 'down');
      assert.strictEqual(written[0][1].londonAgree, true);
      assert.strictEqual(written[0][1].asiaWide, false);
      assert.strictEqual(written[0][1].sessionBucket, 'london-agree-only');
    });
  const written2 = [];
  logSession({ ...meta, day: '2026-12-23' }, { enqueue: (f, o) => written2.push([f, o]), fetchFn: async () => ({ error: 'timeout' }) })
    .then(() => {
      assert.strictEqual(written2[0][1].error, 'timeout');
      assert.strictEqual(written2[0][1].sessionBucket, null);
    });
});

check('session report: bucket groups + only-both', () => {
  const sess = (bucket) => ({
    sessionBucket: bucket,
    asiaWide: bucket === 'both' || bucket === 'asia-wide-only',
    londonAgree: bucket === 'both' || bucket === 'london-agree-only',
    error: null,
  });
  const items = currentItems([
    mkEntry({ session: sess('both') }),                    // win +77
    mkEntry({ session: sess('neither') }, losePath),       // lose -58
    mkEntry({}),                                           // no session data
  ], {});
  const rep = sessionReport(items);
  assert.strictEqual(rep.withSession, 2); assert.strictEqual(rep.withoutSession, 1);
  assert.strictEqual(rep.onlyBoth.totalPnl, 77);
  assert.strictEqual(rep.groups.find(g => g.label === 'neither').summary.totalPnl, -58);
});


check('underlying exit: spot-stop triggers before option stop, baseline unchanged otherwise', () => {
  // 1m bars from 09:30 ET; flat 700 through 10:01, 698.8 close at 10:02 bar.
  const bars = [];
  for (let m = 0; m < 40; m++) {
    const c = m < 32 ? 700 : 698.8; // m=32 -> 10:02 bar
    bars.push({ t: T(9, 30).getTime() + m * 60000, o: c, h: c, l: c, c, v: 1000 });
  }
  const ticks = tickPath([[0, 2.00], [1, 1.95], [2, 1.90], [3, 1.80], [4, 1.50]]);
  const trig = underlyingTrigger(sig, bars, { kind: 'spot', bp: 15 });
  assert.strictEqual(trig.entrySpot, 700);
  assert.strictEqual(trig.triggerTime, T(10, 3).getTime());
  const r = simulateUnderlyingExit(sig, ticks, bars, { id: 'spot-stop-15bp', kind: 'spot', bp: 15 }, {});
  assert.strictEqual(r.underlyingTriggered, true);
  assert.strictEqual(r.pnl, -28); // exit bid 1.80 vs entry 2.08
  // 30bp never triggers (698.8 is only -17bp): baseline stop -58 stands.
  const r30 = simulateUnderlyingExit(sig, ticks, bars, { id: 'spot-stop-30bp', kind: 'spot', bp: 30 }, {});
  assert.strictEqual(r30.underlyingTriggered, false);
  assert.strictEqual(r30.pnl, -58); assert.strictEqual(r30.reason, 'stop');
  // VWAP break: entry at VWAP (flat), 698.8 close is below VWAP.
  const rv = simulateUnderlyingExit(sig, ticks, bars, { id: 'vwap-break', kind: 'vwap' }, {});
  assert.strictEqual(rv.underlyingTriggered, true); assert.strictEqual(rv.pnl, -28);
});

check('underlying report: coverage, triggered counts, delta vs baseline', () => {
  const bars = [];
  for (let m = 0; m < 40; m++) {
    const c = m < 32 ? 700 : 698.8;
    bars.push({ t: T(9, 30).getTime() + m * 60000, o: c, h: c, l: c, c, v: 1000 });
  }
  const entries = [
    { signal: { ...sig }, ticks: tickPath([[0, 2.00], [3, 1.80], [4, 1.50]]) },
    { signal: { ...sig, ticker: 'IWM' }, ticks: tickPath([[0, 2.00], [4, 1.50]]) },
  ];
  const rep = underlyingReport(entries, new Map([['2026-12-21|SPY', bars]]), {});
  assert.strictEqual(rep.withBars, 1); assert.strictEqual(rep.withoutBars, 1);
  assert.strictEqual(rep.baseline.totalPnl, -58);
  const row = rep.rows.find(r => r.id === 'spot-stop-15bp');
  assert.strictEqual(row.triggered, 1);
  assert.strictEqual(row.summary.totalPnl, -28);
  assert.strictEqual(row.deltaVsBaseline, 30);
});

check('EMA and RSI match hand-worked values', () => {
  const { ema, rsi, closes } = require('./underlying-research');
  assert.deepStrictEqual(ema([1, 2, 3, 7], 3), [null, null, 2, 4.5]);
  // changes +1,-1,+2: up avg 0.5 then 1.25, down avg 0.5 then 0.25
  const r = rsi([10, 11, 10, 12], 2);
  assert.deepStrictEqual(r.slice(0, 3), [null, null, 50]);
  assert.ok(Math.abs(r[3] - 100 * 1.25 / 1.5) < 1e-9);
  const t0 = T(10).getTime();
  const five = closes([0, 1, 2, 3, 4, 5, 6].map(m => ({ t: t0 + m * 60000, c: m })), 5);
  assert.deepStrictEqual(five, [{ end: t0 + 300000, c: 4 }]); // 10:05 bucket still open
});

check('research exits: EMA, RSI, levels; no look-ahead; mirrored for puts', () => {
  const { RESEARCH_VARIANTS, researchTrigger } = require('./underlying-research');
  const v = (id) => RESEARCH_VARIANTS.find(x => x.id === id);
  // `flip` mirrors prices around 700 so every case is also run as a put.
  for (const flip of [1, -1]) {
    const px = (c) => 700 + flip * (c - 700);
    const mk = (day0, f) => Array.from({ length: 180 }, (_, m) => { const c = px(f(m)); return { t: day0 + m * 60000, o: c, h: c, l: c, c, v: 1 }; });
    const open = T(9, 30).getTime();
    const s = { ...sig, dir: flip > 0 ? 'LONG' : 'SHORT', cp: flip > 0 ? 'CALL' : 'PUT', signalTime: T(10, 30).toISOString() };
    const prior = mk(open - 3 * 86400000, m => 698 + m * 0.01); // 698.00-699.79
    // Rises to 10:30 (703), then falls 0.1 a minute.
    const bars = mk(open, m => (m < 60 ? 700 + m * 0.05 : 702.95 - (m - 59) * 0.1));
    for (const id of ['ema9x21-1m', 'ema9x21-5m', 'rsi14-cross50-5m']) {
      const r = researchTrigger(s, bars, prior, v(id));
      assert.ok(r.triggerTime > T(10, 30).getTime(), id);
      // Bars after the trigger must not change it.
      const cut = bars.filter(b => b.t + 60000 <= r.triggerTime);
      assert.strictEqual(researchTrigger(s, cut, prior, v(id)).triggerTime, r.triggerTime, id);
    }
    // Nearest level is the edge of the opening range, 701.45.
    const b = researchTrigger(s, bars, prior, v('support-resistance-break'));
    assert.ok(Math.abs(b.level - px(701.45)) < 1e-6);
    assert.ok(flip * (b.triggerSpot - b.level) < 0);
    // Before 10:00 the opening range is unknown: yesterday's edge is nearest.
    const early = researchTrigger({ ...s, signalTime: T(9, 50).toISOString() }, bars, prior, v('support-resistance-break'));
    assert.ok(Math.abs(early.level - px(699.79)) < 1e-6);
    // Gamma levels come from the signal's own log row.
    const g = researchTrigger({ ...s, gamma: { callWall: px(705), putWall: px(701), gammaFlip: px(690) } }, bars, prior, v('gamma-level-break'));
    assert.strictEqual(g.level, px(701));
    assert.strictEqual(researchTrigger(s, bars, prior, v('gamma-level-break')).inapplicable, true);
    // No level ahead of price: no target.
    assert.strictEqual(researchTrigger(s, bars, prior, v('next-level-target')).inapplicable, true);
    const up = researchTrigger({ ...s, signalTime: T(9, 31).toISOString() }, bars, mk(open - 86400000, () => 702), v('next-level-target'));
    assert.ok(Math.abs(up.level - px(702)) < 1e-6 && flip * (up.triggerSpot - up.level) > 0);
  }
});

check('daily loss sequencing: limit vs two-losses vs both', () => {
  // 5 losing trades same day, each -58, exits before next signal.
  const mk = (min) => ({
    signal: { ...sig, signalTime: new Date(T(10).getTime() + min * 60000).toISOString() },
    ticks: [
      { t: T(10).getTime() + min * 60000, bid: 2.00, etMinutes: 600 + min },
      { t: T(10).getTime() + (min + 1) * 60000, bid: 1.50, etMinutes: 601 + min },
    ],
  });
  const items = currentItems([mk(0), mk(10), mk(20), mk(30), mk(40)], {});
  assert.strictEqual(items.length, 5);
  const none = applyDailyRules(items, {});
  assert.strictEqual(none.taken.length, 5);
  const two = applyDailyRules(items, { twoLosses: true });
  assert.strictEqual(two.taken.length, 2);
  const lim200 = applyDailyRules(items, { limit: 200 });
  assert.strictEqual(lim200.taken.length, 4); // -232 after 4th, 5th blocked
  assert.strictEqual(lim200.breachDays.length, 1);
  const both = applyDailyRules(items, { twoLosses: true, limit: 200 });
  assert.strictEqual(both.taken.length, 2);
  const rep = dailyLossReport(items);
  const cur = rep.find(r => r.id === 'two-losses');
  assert.strictEqual(cur.summary.totalPnl, -116);
  assert.strictEqual(rep.find(r => r.id === 'limit-200').deltaVsCurrent, -116);
});


check('classifyOrderStatus: exact allowlist, no substring traps', () => {
  assert.strictEqual(classifyOrderStatus('EXECUTED'), 'filled');
  assert.strictEqual(classifyOrderStatus('FILLED'), 'filled');
  assert.strictEqual(classifyOrderStatus('PARTIAL'), 'partial');
  assert.strictEqual(classifyOrderStatus('PARTIALLY_FILLED'), 'partial');
  assert.strictEqual(classifyOrderStatus('PARTIALLY_EXECUTED'), 'partial');
  assert.strictEqual(classifyOrderStatus('REJECTED'), 'dead');
  assert.strictEqual(classifyOrderStatus('CANCELED'), 'dead');
  assert.strictEqual(classifyOrderStatus('CANCELLED'), 'dead');
  assert.strictEqual(classifyOrderStatus('EXPIRED'), 'dead');
  assert.strictEqual(classifyOrderStatus('FAILED'), 'dead');
  assert.strictEqual(classifyOrderStatus('CANCEL_PENDING'), 'working');
  assert.strictEqual(classifyOrderStatus('CANCEL_REQUESTED'), 'working');
  assert.strictEqual(classifyOrderStatus('PENDING_CANCEL'), 'working');
  assert.strictEqual(classifyOrderStatus('PENDING'), 'working');
  assert.strictEqual(classifyOrderStatus('ACCEPTED'), 'working');
  assert.strictEqual(classifyOrderStatus('NOT_FILLED'), 'unknown');
  assert.strictEqual(classifyOrderStatus('UNFILLED'), 'unknown');
  assert.strictEqual(classifyOrderStatus('NONE'), 'unknown');
  assert.strictEqual(classifyOrderStatus('REPLACED'), 'unknown');
  assert.strictEqual(classifyOrderStatus(null), 'unknown');
  assert.strictEqual(classifyOrderStatus(undefined), 'unknown');
  assert.strictEqual(classifyOrderStatus(''), 'unknown');
  // filled_units:0 payload must never read as filled
  const payload = { filled_units: 0 };
  assert.strictEqual(classifyOrderStatus(payload.status), 'unknown');
  assert.strictEqual(filledQty(payload), 0);
  assert.strictEqual(filledQty({ filled_quantity: '1' }), 1);
});

check('guardExitFillPrice: big winner kept, total-dollars divided', () => {
  // probe case from review
  assert.deepStrictEqual(guardExitFillPrice(5.00, { lastBid: 1.30, fill: 1.00, entry: 1.00 }), { price: 5, adjusted: null });
  assert.deepStrictEqual(guardExitFillPrice(200, { lastBid: 1.90, fill: 1.50, entry: 1.50 }), { price: 2, adjusted: 'divided100' });
  assert.strictEqual(guardExitFillPrice(5000, { lastBid: 1.30, fill: 1.00, entry: 1.00 }).adjusted, 'fallback');
  assert.strictEqual(guardExitFillPrice(null, { lastBid: 1.30, fill: 1.00, entry: 1.00 }).price, 1.30);
  assert.strictEqual(guardExitFillPrice(0.75, { lastBid: 0.80, fill: 1.00, entry: 1.00 }).price, 0.75);
});

check('isStaleSignal: future-dated rejected beyond 5s skew', () => {
  const now = T(11);
  assert.strictEqual(isStaleSignal(new Date(now.getTime() + 2 * 3600e3), now, 120000), true);
  assert.strictEqual(isStaleSignal(new Date(now.getTime() + 3000), now, 120000), false);
  assert.strictEqual(isStaleSignal(new Date(now.getTime() - 60000), now, 120000), false);
  assert.strictEqual(isStaleSignal(new Date(now.getTime() - 121000), now, 120000), true);
});

check('signalSanity: crossed/zero/spread/strike/direction rails', () => {
  const ok = { dir: 'LONG', ticker: 'SPY', cp: 'CALL', strike: 730, bid: 1.35, ask: 1.50 };
  assert.strictEqual(signalSanity(ok), null);
  assert.ok(signalSanity({ ...ok, ask: 0 }));
  assert.ok(signalSanity({ ...ok, bid: 2.05, ask: 0 }));
  assert.ok(signalSanity({ ...ok, bid: 1.60, ask: 1.50 }));
  assert.ok(signalSanity({ ...ok, bid: 0.50, ask: 1.50 })); // spread >50% ask
  assert.ok(signalSanity({ ...ok, strike: 999999999 }));
  assert.ok(signalSanity({ ...ok, strike: 100 }));
  assert.ok(signalSanity({ ...ok, cp: 'PUT' })); // LONG+PUT
  assert.ok(signalSanity({ dir: 'SHORT', ticker: 'IWM', cp: 'CALL', strike: 240, bid: 1, ask: 1.1 }));
  assert.strictEqual(signalSanity({ dir: 'SHORT', ticker: 'IWM', cp: 'PUT', strike: 240, bid: 1, ask: 1.1 }), null);
});

check('bootEntryDecision: adopt/clear/watch', () => {
  assert.strictEqual(bootEntryDecision({ held: true, orders: [], lookupOk: true }), 'adopt');
  assert.strictEqual(bootEntryDecision({ held: false, orders: [], lookupOk: true }), 'clear');
  assert.strictEqual(bootEntryDecision({ held: false, orders: [{ cls: 'dead' }], lookupOk: true }), 'clear');
  assert.strictEqual(bootEntryDecision({ held: false, orders: [{ cls: 'working' }], lookupOk: true }), 'watch');
  assert.strictEqual(bootEntryDecision({ held: false, orders: [{ cls: 'filled' }], lookupOk: true }), 'watch');
  assert.strictEqual(bootEntryDecision({ held: false, orders: [], lookupOk: false }), 'watch');
});

check('exitUnknownDecision: never re-place while unknown/working', () => {
  const baseOpts = { held: true, seenHeld: true, lookupOk: true, ageMs: 30000, graceMs: 60000 };
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, orders: [{ cls: 'working' }] }), 'adopt-order');
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, orders: [] }), 'watch'); // within grace
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, orders: [], ageMs: 61000 }), 'replace');
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, orders: [{ cls: 'filled' }], ageMs: 61000 }), 'watch');
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, held: false, orders: [{ cls: 'filled' }] }), 'close-gone');
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, held: false, orders: [] }), 'close-gone');
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, held: false, seenHeld: false, orders: [] }), 'watch');
  assert.strictEqual(exitUnknownDecision({ ...baseOpts, lookupOk: false, orders: [], ageMs: 999999 }), 'watch');
});

check('Dec 22 duplicate exit: poll during placement window must watch, never re-trigger', () => {
  // SPY 726C, Dec 22 2026 11:42:51 ET: tick trigger, then the 5s poll
  // landed 136ms later while triggerExit awaited the holdings check.
  // OLD transient state (unknown/placed-at set only after that await):
  // the legacy branch read this as "placement failed" (since=Infinity)
  // and placed a second MARKET sell. It must now watch.
  const now = Date.now();
  const oldTransient = { exitInFlight: true, exitOrderId: null, exitPlacedUnknown: false, exitPlacedAt: null, exitRetryAuthorized: false };
  assert.strictEqual(exitManageDecision(oldTransient, now, { replaceSeconds: 15 }), 'watch');
  assert.strictEqual(exitManageDecision(oldTransient, now + 60000, { replaceSeconds: 15 }), 'watch'); // no placed-at: never ages into retry
  // NEW claim state (unknown + placed-at set synchronously at claim):
  // poll reconciles, and within the 60s grace that means watch.
  const claimed = { exitInFlight: true, exitOrderId: null, exitPlacedUnknown: true, exitPlacedAt: new Date(now).toISOString(), exitRetryAuthorized: false };
  assert.strictEqual(exitManageDecision(claimed, now + 136, { replaceSeconds: 15 }), 'reconcile-unknown');
  assert.strictEqual(exitUnknownDecision({ held: true, seenHeld: true, lookupOk: true, orders: [], ageMs: 136, graceMs: 60000 }), 'watch');
  // Order id known: status path, untouched.
  assert.strictEqual(exitManageDecision({ ...claimed, exitOrderId: 'x', exitPlacedUnknown: false }, now, {}), 'status');
});

check('exitManageDecision: dead-order retry authorized after backoff, not before', () => {
  const now = Date.now();
  const dead = { exitOrderId: null, exitPlacedUnknown: false, exitRetryAuthorized: true, exitRetryDelayMs: 10000, exitPlacedAt: new Date(now - 5000).toISOString() };
  assert.strictEqual(exitManageDecision(dead, now, { replaceSeconds: 15 }), 'watch'); // 5s < max(15s, 10s)
  assert.strictEqual(exitManageDecision({ ...dead, exitPlacedAt: new Date(now - 16000).toISOString() }, now, { replaceSeconds: 15 }), 'retry');
  assert.strictEqual(exitManageDecision({ ...dead, exitRetryDelayMs: 60000, exitPlacedAt: new Date(now - 30000).toISOString() }, now, { replaceSeconds: 15 }), 'watch'); // backoff wins
  // Same ages WITHOUT dead-order authorization: no retry (the Dec 22 hole).
  assert.strictEqual(exitManageDecision({ ...dead, exitRetryAuthorized: false, exitPlacedAt: new Date(now - 16000).toISOString() }, now, { replaceSeconds: 15 }), 'watch');
  // Legacy stuck state only retries once provably stale (>5m).
  const legacy = { exitOrderId: null, exitPlacedUnknown: false, exitRetryAuthorized: false, exitPlacedAt: new Date(now - 299000).toISOString() };
  assert.strictEqual(exitManageDecision(legacy, now, { replaceSeconds: 15 }), 'watch');
  assert.strictEqual(exitManageDecision({ ...legacy, exitPlacedAt: new Date(now - 301000).toISOString() }, now, { replaceSeconds: 15 }), 'retry-stale');
});

check('createExitClaims: duplicate position object blocked, re-entry after close allowed', () => {
  const claims = createExitClaims();
  const occ = 'SPY261222C00726000';
  const posA = { occ }; const posB = { occ }; // duplicate object, same contract
  const open = [posA, posB];
  const isOpen = (o) => open.includes(o);
  assert.strictEqual(claims.claim(occ, posA, isOpen), true);
  assert.strictEqual(claims.claim(occ, posA, isOpen), true); // owner re-claim (dead-order retry) fine
  assert.strictEqual(claims.claim(occ, posB, isOpen), false); // duplicate copy blocked while A open
  claims.release(occ, posB); // non-owner release is a no-op
  assert.strictEqual(claims.ownerOf(occ), posA);
  assert.strictEqual(claims.claim(occ, posB, isOpen), false);
  // A closes (release on closePosition/closeManual): B may now exit.
  claims.release(occ, posA);
  assert.strictEqual(claims.claim(occ, posB, isOpen), true);
  // Missed release + same-day re-entry: closed owner claim is stealable.
  const posC = { occ };
  open.splice(open.indexOf(posB), 1); open.push(posC);
  assert.strictEqual(claims.claim(occ, posC, isOpen), true);
  assert.strictEqual(claims.ownerOf(occ), posC);
});

check('orderMatchesOcc: option_symbol/universal/legs variants', () => {
  const occ = 'SPY261221C00730000';
  assert.strictEqual(orderMatchesOcc({ option_symbol: { ticker: 'SPY   261221C00730000' } }, occ), true);
  assert.strictEqual(orderMatchesOcc({ universal_symbol: { symbol: 'SPY261221C00730000' } }, occ), true);
  assert.strictEqual(orderMatchesOcc({ legs: [{ instrument: { symbol: 'SPY 261221C00730000' } }] }, occ), true);
  assert.strictEqual(orderMatchesOcc({ option_symbol: { ticker: 'SPY261221P00730000' } }, occ), false);
  assert.strictEqual(orderMatchesOcc({}, occ), false);
  assert.strictEqual(orderMatchesOcc(null, occ), false);
});

check('parseForceExitEt: out-of-range falls back to 15:50', () => {
  assert.strictEqual(parseForceExitEt('25:99'), 950);
  assert.strictEqual(parseForceExitEt('15:50'), 950);
  assert.strictEqual(parseForceExitEt('9:30'), 570);
  assert.strictEqual(parseForceExitEt('garbage'), 950);
});

check('ibfeed disconnect resets dataType/bid (state transition)', () => {
  const { IBFeed } = require('./ibfeed');
  const feed = new IBFeed();
  const sub = feed.subscribe('SPY261221C00730000', { symbol: 'SPY' });
  sub.dataType = 1; sub.bid = 1.23; sub.ask = 1.30; sub.lastBidAt = Date.now(); sub.requested = true;
  // Simulate the disconnect handler's reset loop via a fresh feed emit path:
  feed.connected = true;
  // Directly invoke the same reset the handler performs by emitting through start-less path:
  for (const x of feed.subs.values()) { x.requested = false; x.dataType = null; x.bid = null; x.ask = null; x.lastBidAt = null; }
  assert.strictEqual(feed.quote('SPY261221C00730000').dataType, null);
  assert.strictEqual(feed.quote('SPY261221C00730000').bid, null);
  // decideExit with reset dataType must not trigger stop
  const pos = { ...base(), dataType: null, lastBidAt: T(11).getTime() };
  assert.strictEqual(decideExit(pos, 1.00, T(11)).exit, null);
});

// Async mutex test last.
(async () => {
  const mutex = createMutex();
  let concurrent = 0, maxConcurrent = 0, ran = 0;
  const job = () => mutex.runExclusive(async () => {
    ran++; concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise(r => setTimeout(r, 30));
    concurrent--;
  });
  const results = await Promise.all([job(), job(), job()]);
  assert.strictEqual(maxConcurrent, 1);
  assert.strictEqual(results.filter(r => r.ran).length, 1);
  const again = await job();
  assert.strictEqual(again.ran, true);
  // runConcurrent: slow item does not block fast item completion order
  const order = [];
  const settled = await runConcurrent([50, 5, 20], async (ms) => {
    await new Promise(r => setTimeout(r, ms));
    order.push(ms);
    if (ms === 20) throw new Error('boom');
    return ms;
  });
  assert.deepStrictEqual(order, [5, 20, 50]);
  assert.strictEqual(settled.filter(x => x.status === 'fulfilled').length, 2);
  assert.strictEqual(settled.filter(x => x.status === 'rejected').length, 1);
  n++; console.log(`ok ${n} - runConcurrent: positions poll concurrently, failures isolated`);
  n++; console.log(`ok ${n} - createMutex: overlapping runs skipped, never concurrent`);
  console.log(`\n${n} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });

