'use strict';
/*
 * Live-entry gate tests: a blank SIGNAL_AUTHOR_ALLOWLIST must keep every
 * new entry simulated. Run: node test-live-gate.js (no deps, no network).
 *
 * The end-to-end cases run the real executor.js in a child process. This
 * same file is preloaded there (see preload()) and replaces the SnapTrade
 * SDK, the IB client, fetch and https with fakes, so no order can leave the
 * machine. The clock is pinned inside the trading window.
 */
if (process.env.LIVE_GATE_CHILD) preload();
else main().catch(e => { console.error(e); process.exit(1); });

function preload() {
  const Module = require('module');
  const { EventEmitter } = require('events');
  const RealDate = Date;
  const offset = Number(process.env.LIVE_GATE_NOW) - RealDate.now();
  global.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + offset); }
    static now() { return RealDate.now() + offset; }
  };
  const held = JSON.parse(process.env.LIVE_GATE_HELD || '[]');
  class Snaptrade {
    constructor() {
      this.trading = {
        placeMlegOrder: async (o) => {
          console.log(`FAKE_ORDER ${o.legs[0].action} ${o.legs[0].instrument.symbol}`);
          return { data: { brokerage_order_id: 'fake-1' } };
        },
      };
      this.accountInformation = {
        getAccountOrder: async () => ({ data: { status: 'PENDING' } }),
        getAllAccountPositions: async () => ({ data: held.map(symbol => ({ instrument: { symbol }, units: 1 })) }),
        getUserAccountRecentOrders: async () => ({ data: [] }),
      };
    }
  }
  class IBApi extends EventEmitter { connect() {} disconnect() {} reqMktData() {} cancelMktData() {} }
  const offline = () => { throw new Error('network disabled in test'); };
  const fakes = {
    'snaptrade-typescript-sdk': { Snaptrade, SnaptradeAuth: { personalApiKey: () => ({}) } },
    '@stoqey/ib': {
      IBApi, SecType: { OPT: 'OPT' },
      EventName: { connected: 'connected', disconnected: 'disconnected', error: 'error', tickPrice: 'tickPrice', marketDataType: 'marketDataType' },
    },
  };
  const load = Module._load;
  Module._load = function (id, ...rest) { return fakes[id] || load.call(this, id, ...rest); };
  const https = require('https');
  https.request = offline; https.get = offline;
  global.fetch = async () => offline();
}

async function main() {
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const net = require('net');
  const { spawn } = require('child_process');

  let n = 0;
  async function check(name, fn) { await fn(); n++; console.log(`ok ${n} - ${name}`); }

  const LIVE = {
    LIVE_TRADING: '1', SNAPTRADE_CLIENT_ID: 'fake', SNAPTRADE_CONSUMER_KEY: 'fake', SNAPTRADE_ACCOUNT_ID: 'fake',
  };
  // Monday Dec 21, 2026 (EST = UTC-5).
  const at = (hh, mm) => Date.UTC(2026, 11, 21, hh + 5, mm);
  const tmpDirs = [];
  const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'live-gate-')); tmpDirs.push(d); return d; };
  const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  async function until(what, fn) {
    for (let i = 0; i < 200; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  // Start executor.js with only the given settings; nothing is inherited
  // from the caller's environment except PATH.
  async function withExecutor(env, opts, fn) {
    const dir = tmpDir();
    if (opts.state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(opts.state));
    const port = await freePort();
    let out = '';
    const child = spawn(process.execPath, ['--require', __filename, path.join(__dirname, 'executor.js')], {
      env: {
        PATH: process.env.PATH, PORT: String(port), DATA_DIR: dir, TICKERS: 'SPY', SIGNAL_SECRET: 's3cret',
        LIVE_GATE_CHILD: '1', LIVE_GATE_NOW: String(opts.now || at(11, 0)), LIVE_GATE_HELD: JSON.stringify(opts.held || []), ...env,
      },
    });
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const exited = new Promise(r => child.once('exit', r));
    const url = `http://127.0.0.1:${port}`;
    const ctx = {
      out: () => out,
      orders: () => out.split('\n').filter(l => l.startsWith('FAKE_ORDER ')),
      status: async () => (await fetch(`${url}/api/status`)).json(),
      signal: async (author) => (await fetch(`${url}/signal`, {
        method: 'POST',
        headers: { 'x-executor-secret': 's3cret' },
        body: JSON.stringify({
          id: 'm1', author, timestamp: new Date(opts.now || at(11, 0)).toISOString(),
          content: 'LONG SPY → CALL 730 entry mid $2.00 (bid 1.95 / ask 2.05) TP ref +50% -> $3.00',
        }),
      })).json(),
    };
    try {
      await until('executor to listen', () => {
        if (child.exitCode != null) throw new Error(`executor exited ${child.exitCode}`);
        return out.includes('listening on');
      });
      await fn(ctx);
    } catch (e) { e.message += `\n--- executor output ---\n${out}`; throw e; }
    finally { child.kill('SIGKILL'); await exited; }
  }

  try {
    await check('liveEnabled: requires at least one approved author', () => {
      const saved = { ...process.env };
      try {
        Object.assign(process.env, LIVE, { DATA_DIR: tmpDir() });
        const live = require('./live');
        delete process.env.SIGNAL_AUTHOR_ALLOWLIST;
        assert.strictEqual(live.liveEnabled(), false);
        for (const blank of ['', '   ', ' , ,']) {
          process.env.SIGNAL_AUTHOR_ALLOWLIST = blank;
          assert.strictEqual(live.liveEnabled(), false, JSON.stringify(blank));
          assert.strictEqual(live.authorAllowlistMissing(), true);
        }
        process.env.SIGNAL_AUTHOR_ALLOWLIST = 'Approved Bot';
        assert.strictEqual(live.liveEnabled(), true);
        assert.strictEqual(live.authorAllowlistMissing(), false);
        // Shadow mode with no authors is a normal setup, not a fault.
        process.env.LIVE_TRADING = '0'; process.env.SIGNAL_AUTHOR_ALLOWLIST = '';
        assert.strictEqual(live.liveEnabled(), false);
        assert.strictEqual(live.authorAllowlistMissing(), false);
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
    });

    await check('live + blank allowlist: signal is simulated, no order placed', () =>
      withExecutor({ ...LIVE, SIGNAL_AUTHOR_ALLOWLIST: '' }, {}, async (x) => {
        assert.match(x.out(), /SIGNAL_AUTHOR_ALLOWLIST is blank: live entries refused/);
        const r = await x.signal('Mallory');
        assert.strictEqual(r.action, 'shadow_entry');
        const s = await x.status();
        assert.strictEqual(s.mode, 'shadow');
        assert.strictEqual(s.authorAllowlistMissing, true);
        assert.deepStrictEqual(x.orders(), []);
      }));

    await check('live + allowlist: approved author reaches the (fake) broker once', () =>
      withExecutor({ ...LIVE, SIGNAL_AUTHOR_ALLOWLIST: 'Approved Bot' }, {}, async (x) => {
        assert.strictEqual((await x.signal('Approved Bot')).action, 'live_entry');
        assert.strictEqual(x.orders().length, 1);
        assert.match(x.orders()[0], /^FAKE_ORDER BUY_TO_OPEN SPY/);
      }));

    await check('live + allowlist: other authors rejected, no order placed', () =>
      withExecutor({ ...LIVE, SIGNAL_AUTHOR_ALLOWLIST: 'Approved Bot' }, {}, async (x) => {
        const r = await x.signal('Mallory');
        assert.strictEqual(r.action, 'ignored');
        assert.strictEqual(r.reason, 'author not allowlisted');
        assert.deepStrictEqual(x.orders(), []);
      }));

    await check('shadow + blank allowlist: simulated trading unchanged, no startup error', () =>
      withExecutor({ LIVE_TRADING: '0', SIGNAL_AUTHOR_ALLOWLIST: '' }, {}, async (x) => {
        assert.strictEqual((await x.signal('Anyone')).action, 'shadow_entry');
        assert.doesNotMatch(x.out(), /live entries refused/);
        assert.deepStrictEqual(x.orders(), []);
      }));

    await check('live + blank allowlist: an already-open live position still force-exits', () => {
      const pos = {
        occ: 'SPY261221C00730000', occ21: 'SPY   261221C00730000', ticker: 'SPY', dir: 'LONG', cp: 'CALL', strike: 730,
        qty: 1, entry: 2.05, mode: 'live', day: '2026-12-21', entryTime: new Date(at(11, 0)).toISOString(),
        entryConfirmed: true, entryOrderId: 'old-1', fillPrice: 2.05, seenHeld: true,
        fillConfirmedAt: new Date(at(11, 1)).toISOString(), peakBid: null, trailArmed: false,
        lastBid: null, lastBidAt: null, dataType: null, absentCount: 0, reserved: false,
        exitInFlight: false, exitOrderId: null,
      };
      return withExecutor({ ...LIVE, SIGNAL_AUTHOR_ALLOWLIST: '' },
        { now: at(15, 51), held: [pos.occ21], state: { open: [pos], days: {} } }, async (x) => {
          await until('force-exit sell', () => x.orders().length);
          assert.deepStrictEqual(x.orders(), [`FAKE_ORDER SELL_TO_CLOSE ${pos.occ21}`]);
        });
    });
  } finally { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); }
  console.log(`\n${n} tests passed`);
}
