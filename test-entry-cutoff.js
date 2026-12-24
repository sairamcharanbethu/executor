'use strict';
/*
 * Entry cutoff tests. Run: node test-entry-cutoff.js
 * The second half loads the real executor.js and posts signals to it with
 * the clock, broker, market data and network stubbed: nothing here can
 * place an order.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { parseEntryCutoffMinutes, entryCutoffEt } = require('./guards');

let n = 0;
const realLog = console.log;
function ok(name) { n++; realLog(`ok ${n} - ${name}`); }

assert.strictEqual(parseEntryCutoffMinutes(undefined), 20);
assert.strictEqual(parseEntryCutoffMinutes('30'), 30);
assert.strictEqual(parseEntryCutoffMinutes('0'), 0);
for (const bad of ['', 'abc', '-5', '1.5', '999', '15:30']) assert.strictEqual(parseEntryCutoffMinutes(bad), 20, bad);
ok('parseEntryCutoffMinutes: default 20, bad values fall back');

assert.strictEqual(entryCutoffEt(950, 20), 930);
assert.strictEqual(entryCutoffEt(770, 20), 750);
assert.strictEqual(entryCutoffEt(1000, 20), 960);
ok('entryCutoffEt: follows the forced sale, capped at the close');

// --- real executor.js, everything external stubbed ---
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-cutoff-'));
for (const k of Object.keys(process.env)) if (/^(SNAPTRADE_|DISCORD_|ZEROGEX_)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  DATA_DIR: dataDir, PORT: '0', TICKERS: 'SPY', SIGNAL_SECRET: 'test', SIGNAL_AUTHOR_ALLOWLIST: 'SAM', EARLY_CLOSE_DATES: '',
  FORCE_EXIT_ET: '15:50', ENTRY_CUTOFF_MINUTES: '', MAX_OPEN: '99', MAX_PREMIUM_USD: '350',
});

const orders = [];
const stub = (file, exports) => {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
const refuse = async () => { throw new Error('stubbed broker'); };
stub('./live', new Proxy({
  liveEnabled: () => true, ENTRY_ONLY: true, MAX_PREMIUM_USD: 350, SLIPPAGE: 0.03, occ21: () => 'TEST',
  place: async (...args) => { orders.push(args); return { brokerage_order_id: `T${orders.length}` }; },
}, { get: (t, k) => (k in t ? t[k] : refuse) }));
class FakeFeed extends EventEmitter {
  constructor() { super(); this.connected = false; }
  start() {} subscribe() {} unsubscribe() {} quote() { return null; }
  status() { return { ibConnected: false, subscriptions: [] }; }
}
stub('./ibfeed', { IBFeed: FakeFeed, contractFor: () => ({}) });
const recorded = [];
stub('./recorder', { BidPathRecorder: class {
  noteSignal(m) { recorded.push(m.messageId); } indexSignal() {} enqueue() {} sweep() {} restore() {} status() { return null; } has() { return false; }
} });
stub('./gamma', { logGamma() {} });
stub('./session', { logSession() {} });
global.fetch = refuse;

const RealDate = Date;
let nowMs = 0;
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(nowMs); }
  static now() { return nowMs; }
};
// Monday Dec 21, 2026 (EST = UTC-5).
const at = (hh, mm, ss) => RealDate.UTC(2026, 11, 21, hh + 5, mm, ss || 0);

let server;
const createServer = http.createServer;
http.createServer = (...a) => (server = createServer(...a));
nowMs = at(11, 0);
console.log = () => {};
require('./executor');

function request(method, url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url, headers: { 'x-executor-secret': 'test' } }, res => {
      let s = ''; res.on('data', c => { s += c; }); res.on('end', () => resolve(JSON.parse(s)));
    });
    req.on('error', reject); req.end(body);
  });
}
let id = 0;
async function signal(signalMs, clockMs) {
  nowMs = clockMs == null ? signalMs : clockMs;
  id++;
  const content = `LONG SPY → CALL ${700 + id} entry mid $2.00 (bid 1.95 / ask 2.05) TP ref +50% -> $3.00`;
  const r = await request('POST', '/signal', JSON.stringify({ id: `m${id}`, author: 'SAM', content, timestamp: new RealDate(signalMs).toISOString() }));
  return { ...r, sent: `m${id}` };
}

(async () => {
  if (!server.listening) await new Promise(r => server.once('listening', r));

  let r = await signal(at(15, 29, 59));
  assert.strictEqual(r.action, 'live_entry', r.reason);
  assert.strictEqual(orders.length, 1); assert.strictEqual(orders[0][1], 'BUY_TO_OPEN');
  ok('15:29:59 ET still buys');

  for (const [h, m] of [[15, 30], [15, 49], [15, 50], [15, 59]]) {
    r = await signal(at(h, m));
    assert.strictEqual(r.action, 'skipped');
    assert.match(r.reason, /past entry cutoff \(15:30 ET, 20m before force-exit\)/);
    assert.ok(recorded.includes(r.sent), 'late signal is still recorded for research');
  }
  assert.strictEqual(orders.length, 1);
  ok('15:30 to 15:59 ET: skipped, no order, still recorded');

  r = await signal(at(15, 29, 30), at(15, 30, 10));
  assert.match(r.reason, /past entry cutoff/); assert.strictEqual(orders.length, 1);
  ok('signal sent before the cutoff but received after it: no order');

  r = await signal(at(16, 0));
  assert.match(r.reason, /outside trading window/);
  r = await signal(at(9, 29));
  assert.match(r.reason, /outside trading window/); assert.strictEqual(orders.length, 1);
  ok('outside market hours keeps its own reason');

  // Thursday Dec 24, 2026: 13:00 ET close, so forced sale 12:50, cutoff 12:30.
  const eve = (hh, mm, ss) => at(hh, mm, ss) + 3 * 86400000;
  r = await signal(eve(12, 29, 59));
  assert.strictEqual(r.action, 'live_entry', r.reason); assert.strictEqual(orders.length, 2);
  for (const [h, m] of [[12, 30], [12, 50], [13, 30]]) {
    r = await signal(eve(h, m));
    assert.match(r.reason, /past entry cutoff \(12:30 ET/);
  }
  assert.strictEqual(orders.length, 2);
  nowMs = eve(12, 0);
  assert.strictEqual((await request('GET', '/api/status')).rules.tradingWindow, 'Mon-Fri 09:30-12:30 ET');
  ok('early-close day: buys stop at 12:30 ET');

  nowMs = at(15, 29);
  let rules = (await request('GET', '/api/status')).rules;
  assert.strictEqual(rules.tradingWindow, 'Mon-Fri 09:30-15:30 ET'); assert.strictEqual(rules.inWindow, true);
  nowMs = at(15, 30);
  rules = (await request('GET', '/api/status')).rules;
  assert.strictEqual(rules.inWindow, false);
  ok('dashboard status shows the entry cutoff');

  realLog(`\n${n} tests passed`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
