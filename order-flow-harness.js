'use strict';
/*
 * Test harness for test-order-flow.js: runs the REAL, unmodified
 * executor.js + live.js + ibfeed.js against in-memory brokers.
 *
 * Faked at the npm-package boundary, so the repo's own broker code runs:
 *   snaptrade-typescript-sdk -> FakeSnapTrade (orders, holdings)
 *   @stoqey/ib               -> FakeIBApi (market data; order calls throw)
 * Also replaced: the clock and timers, the HTTP listener (requests are
 * handed straight to the handler), and gamma.js / session.js (research
 * lookups that call outside services).
 *
 * No test can reach a real broker: credentials are dummies, every env var
 * the code reads is cleared first, and all sockets and fetch are blocked.
 */
process.env.TZ = 'America/Toronto';
const { EventEmitter } = require('events');
const { mock } = require('node:test');
const Module = require('module');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const REPO = __dirname;
const SECRET = 'test-secret';
const AUTHOR = 'SAM';
// Monday Dec 21, 2026, 11:00 ET: mid-session, far from open and close.
const START = Date.UTC(2026, 11, 21, 16, 0);

// --- no network ---
const networkAttempts = [];
function blocked(what) {
  networkAttempts.push(what);
  return new Error(`network blocked in tests: ${what}`);
}
net.Socket.prototype.connect = function connect() { throw blocked('socket'); };
globalThis.fetch = async (url) => { throw blocked(`fetch ${url}`); };

// --- fake SnapTrade ---
const clone = (x) => JSON.parse(JSON.stringify(x));
class FakeSnapTrade {
  constructor() {
    this.requests = []; // every placeMlegOrder payload, accepted or not
    this.orders = []; // orders the broker accepted
    this.cancels = [];
    this.held = new Map(); // symbol -> units
    // What happens to an accepted order: 'EXECUTED' fills at once, any
    // other value is the status it stays in.
    this.onOrder = { BUY_TO_OPEN: 'EXECUTED', SELL_TO_CLOSE: 'EXECUTED' };
    this.price = { BUY_TO_OPEN: 2.00, SELL_TO_CLOSE: 1.00 };
    this.queued = {}; // method -> one-shot behaviours
    this.calls = {};
  }

  get buys() { return this.requests.filter(r => r.legs[0].action === 'BUY_TO_OPEN'); }
  get sells() { return this.requests.filter(r => r.legs[0].action === 'SELL_TO_CLOSE'); }

  // The next call to `method` hangs until the returned function is called.
  holdNext(method) {
    let release;
    const gate = new Promise(r => { release = r; });
    (this.queued[method] ||= []).push({ gate });
    return release;
  }
  // The next call fails: before the broker sees it, or (reached: true)
  // after the broker has already acted on it.
  failNext(method, { reached = false } = {}) {
    (this.queued[method] ||= []).push({ fail: true, reached });
  }

  async _call(method, fn) {
    this.calls[method] = (this.calls[method] || 0) + 1;
    const q = (this.queued[method] || []).shift() || {};
    if (q.gate) await q.gate;
    if (q.fail && !q.reached) throw new Error('timeout of 15000ms exceeded');
    const data = clone(fn());
    if (q.fail) throw new Error('timeout of 15000ms exceeded');
    return { data };
  }

  _fill(order) {
    const buy = order.action === 'BUY_TO_OPEN';
    order.status = 'EXECUTED';
    order.filled_quantity = '1';
    order.execution_price = this.price[order.action].toFixed(2);
    this.held.set(order.sym, (this.held.get(order.sym) || 0) + (buy ? 1 : -1));
  }

  _place(req) {
    const { action, instrument } = req.legs[0];
    if (action === 'SELL_TO_CLOSE' && !(this.held.get(instrument.symbol) > 0)) {
      throw new Error('insufficient shares');
    }
    const order = {
      brokerage_order_id: `order-${this.orders.length + 1}`, sym: instrument.symbol,
      status: 'PENDING', action, option_symbol: { ticker: instrument.symbol },
      total_quantity: '1', filled_quantity: '0', execution_price: null,
    };
    this.orders.push(order);
    if (this.onOrder[action] === 'EXECUTED') this._fill(order);
    else order.status = this.onOrder[action];
    return { brokerage_order_id: order.brokerage_order_id, orders: [order] };
  }

  _find(id) {
    const o = this.orders.find(x => x.brokerage_order_id === id);
    if (!o) throw new Error(`no such order ${id}`);
    return o;
  }

  sdk() {
    const broker = this;
    class Snaptrade {
      constructor() {
        this.trading = {
          placeMlegOrder: (req) => {
            broker.requests.push(clone(req));
            return broker._call('place', () => broker._place(req));
          },
          cancelOrder: ({ brokerageOrderId }) => broker._call('cancel', () => {
            broker.cancels.push(brokerageOrderId);
            broker._find(brokerageOrderId).status = 'CANCELED';
            return { brokerage_order_id: brokerageOrderId };
          }),
        };
        this.accountInformation = {
          getAccountOrder: ({ brokerageOrderId }) => broker._call('orderStatus', () => broker._find(brokerageOrderId)),
          getUserAccountRecentOrders: () => broker._call('recentOrders', () => ({ orders: broker.orders })),
          getAllAccountPositions: () => broker._call('positions', () => ({
            results: [...broker.held].filter(([, units]) => units > 0)
              .map(([symbol, units]) => ({ instrument: { kind: 'option', symbol, raw_symbol: symbol }, units })),
          })),
        };
      }
    }
    return { Snaptrade, SnaptradeAuth: { personalApiKey: (x) => x } };
  }
}

// --- fake Interactive Brokers ---
class FakeIB {
  constructor() { this.subs = new Map(); this.contracts = []; this.barReqs = new Map(); this.barHistory = []; this.barsFail = null; this.orderCalls = []; this.api = null; }

  sdk() {
    const ib = this;
    const EventName = { connected: 'connected', disconnected: 'disconnected', error: 'error', tickPrice: 'tickPrice', marketDataType: 'marketDataType', historicalData: 'historicalData', historicalDataUpdate: 'historicalDataUpdate' };
    class IBApi extends EventEmitter {
      constructor() { super(); ib.api = this; ib.subs.clear(); ib.barReqs.clear(); }
      connect() { queueMicrotask(() => this.emit('connected')); }
      disconnect() {}
      reqMktData(reqId, contract) {
        ib.subs.set(reqId, contract);
        ib.contracts.push(contract);
        queueMicrotask(() => this.emit('marketDataType', reqId, 1)); // 1 = live data
      }
      cancelMktData(reqId) { ib.subs.delete(reqId); }
      reqHistoricalData(reqId, contract, ...args) {
        ib.barReqs.set(reqId, { symbol: contract.symbol, contract, args });
        queueMicrotask(() => {
          if (ib.barsFail) { this.emit('error', new Error(ib.barsFail.message), ib.barsFail.code, reqId); return; }
          for (const b of ib.barHistory) this.emit('historicalData', reqId, String(b.t / 1000), b.o, b.h, b.l, b.c, b.v);
          this.emit('historicalData', reqId, 'finished-x-y', -1, -1, -1, -1, -1);
        });
      }
      cancelHistoricalData(reqId) { ib.barReqs.delete(reqId); }
      placeOrder() { ib.orderCalls.push('placeOrder'); throw new Error('orders must never go through IB'); }
      placeNewOrder() { ib.orderCalls.push('placeNewOrder'); throw new Error('orders must never go through IB'); }
    }
    return { IBApi, EventName, SecType: { OPT: 'OPT', STK: 'STK' } };
  }

  // One update of the ETF's forming 1-minute bar.
  bar(b, symbol = 'SPY') {
    for (const [reqId, r] of [...this.barReqs]) if (r.symbol === symbol) this.api.emit('historicalDataUpdate', reqId, String(b.t / 1000), b.o, b.h, b.l, b.c, b.v);
  }

  bid(price) { for (const reqId of [...this.subs.keys()]) this.api.emit('tickPrice', reqId, 1, price); }
}

// --- module loading ---
let fakes = null; // the current test's { snaptrade, ib }
const realLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'snaptrade-typescript-sdk') return fakes.snaptrade.sdk();
  if (request === '@stoqey/ib') return fakes.ib.sdk();
  if (request === './gamma') return { logGamma() {} };
  if (request === './session') return { logSession() {} };
  return realLoad.call(this, request, parent, isMain);
};

const SOURCES = fs.readdirSync(REPO).filter(f => f.endsWith('.js') && !f.includes('order-flow'));
const ENV_NAMES = new Set(SOURCES.flatMap(f =>
  [...fs.readFileSync(path.join(REPO, f), 'utf8').matchAll(/process\.env\.(\w+)/g)].map(m => m[1])));

function resetTimers(now) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
}

// Let pending promises (and real file writes) settle; setImmediate is real.
async function settle() { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); }

class Harness {
  constructor(env) {
    this.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-flow-'));
    this.env = {
      DATA_DIR: this.dataDir, LIVE_TRADING: '1', ENTRY_ONLY: '0', TICKERS: 'SPY,IWM',
      SIGNAL_SECRET: SECRET, SIGNAL_AUTHOR_ALLOWLIST: AUTHOR,
      SNAPTRADE_CLIENT_ID: 'fake', SNAPTRADE_CONSUMER_KEY: 'fake', SNAPTRADE_ACCOUNT_ID: 'fake-account',
      ...env,
    };
    this.snaptrade = new FakeSnapTrade();
    this.ib = new FakeIB();
    this.nextId = 1;
    this.logs = []; // executor output, printed only when a test fails
    this.consoleLog = console.log;
    console.log = (...args) => { this.logs.push(args.join(' ')); };
    networkAttempts.length = 0;
    resetTimers(START);
  }

  // Load a fresh executor.js. Called again on the same harness it is a
  // process restart: same disk and broker, all memory gone.
  async boot() {
    fakes = this;
    for (const name of ENV_NAMES) delete process.env[name];
    Object.assign(process.env, this.env);
    for (const f of SOURCES) delete require.cache[path.join(REPO, f)];
    const realCreateServer = http.createServer;
    http.createServer = (handler) => {
      this.handler = handler;
      return { listen: (_port, cb) => queueMicrotask(cb) };
    };
    const before = process.listeners('unhandledRejection');
    try { require(path.join(REPO, 'executor.js')); } finally { http.createServer = realCreateServer; }
    // Drop executor's catch-all so an unhandled rejection fails the test.
    for (const l of process.listeners('unhandledRejection')) if (!before.includes(l)) process.removeListener('unhandledRejection', l);
    await settle();
  }

  // Kill the process mid-flight: its timers die. A broker call it was
  // waiting on must stay held, so the dead process never resumes.
  async crashAndRestart() {
    resetTimers(Date.now());
    await this.boot();
  }

  // Move the clock in small steps, letting async work finish at each.
  async advance(ms, step = 250) {
    for (let done = 0; done < ms; done += step) { mock.timers.tick(Math.min(step, ms - done)); await settle(); }
  }

  request(method, url, { body, secret } = {}) {
    return new Promise((resolve) => {
      const req = new EventEmitter();
      Object.assign(req, { method, url, headers: secret ? { 'x-executor-secret': secret } : {}, destroy() {} });
      let code;
      this.handler(req, { writeHead(c) { code = c; }, end(text) { resolve({ code, body: JSON.parse(text) }); } });
      if (body !== undefined) { req.emit('data', JSON.stringify(body)); req.emit('end'); }
    });
  }

  signal({ id, ticker = 'SPY', dir = 'LONG', strike = 690, bid = 1.90, ask = 2.00, author = AUTHOR, secret = SECRET } = {}) {
    const mid = ((bid + ask) / 2).toFixed(2);
    const content = `${dir} ${ticker} → ${dir === 'LONG' ? 'CALL' : 'PUT'} ${strike} entry mid $${mid} `
      + `(bid ${bid.toFixed(2)} / ask ${ask.toFixed(2)}) TP ref +50% -> $${(ask * 1.5).toFixed(2)}`;
    return this.request('POST', '/signal', {
      secret,
      body: { id: id || `msg-${this.nextId++}`, author, content, timestamp: new Date().toISOString() },
    });
  }

  // Buy one contract and wait until it is filled and seen in holdings.
  async openPosition(opts) {
    const res = await this.signal(opts);
    await this.advance(6000);
    const pos = this.state().open.find(p => p.occ === res.body.occ);
    if (!pos || !pos.entryConfirmed || !pos.seenHeld) throw new Error(`position did not open: ${JSON.stringify(res.body)}`);
    return pos;
  }

  // Make the executor want to sell, without depending on the exact exit
  // rules: the option is suddenly nearly worthless. If the exit strategy
  // changes how a crash is detected, this is the only place to update.
  async priceCollapse() { this.ib.bid(0.01); await settle(); }

  state() { return JSON.parse(fs.readFileSync(path.join(this.dataDir, 'state.json'), 'utf8')); }
  writeState(state) { fs.writeFileSync(path.join(this.dataDir, 'state.json'), JSON.stringify(state)); }
  events(name) {
    const file = path.join(this.dataDir, 'trades.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.event === name);
  }

  async close() {
    await settle();
    mock.timers.reset();
    console.log = this.consoleLog;
    // A late recorder write can land while the folder is being emptied.
    for (let tries = 0; ; tries++) {
      try { fs.rmSync(this.dataDir, { recursive: true, force: true }); break; }
      catch (e) { if (e.code !== 'ENOTEMPTY' || tries >= 20) throw e; await settle(); }
    }
  }
}

module.exports = { Harness, START, settle, networkAttempts };
