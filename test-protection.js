'use strict';
/* Discord messages when a live trade loses its protection. Brokers, clock
 * and Discord are mocked. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Harness, settle } = require('./order-flow-harness');

const HOOK = 'https://discord.test/hook';
const PING = 'https://ping.test/id';
const USER = '123456789012345678';

function scenario(name, fn, env) {
  test(name, async () => {
    const h = new Harness({ DISCORD_ALERT_WEBHOOK_URL: HOOK, DISCORD_ALERT_USER_ID: USER, HEALTHCHECK_URL: PING, ...env });
    const blockedFetch = globalThis.fetch;
    const net = { sent: [], pings: 0, failNext: 0 };
    globalThis.fetch = async (url, opts) => {
      if (url === PING) { net.pings++; return { ok: true }; }
      assert.strictEqual(url, HOOK);
      if (net.failNext > 0) { net.failNext--; throw new Error('offline'); }
      net.sent.push(JSON.parse(opts.body));
      return { ok: true };
    };
    net.about = (re) => net.sent.filter(m => re.test(m.content));
    try { await h.boot(); await fn(h, net); } finally { globalThis.fetch = blockedFetch; await h.close(); }
  });
}
// Keep prices flowing for a while.
async function trade(h, ms, price = 2.10) { for (let t = 0; t < ms; t += 5000) { h.ib.bid(price); await h.advance(5000); } }
const NO_STOP = /has no working stop/;

scenario('IB disconnect: one message with the details, then an all-clear', async (h, net) => {
  await h.openPosition(); await trade(h, 10000);
  assert.strictEqual(net.about(NO_STOP).length, 0);
  h.ib.api.connect = () => {}; // IB stays away
  h.ib.api.emit('disconnected');
  await h.advance(10000);
  assert.strictEqual(net.about(NO_STOP).length, 0, 'a short gap is not reported');
  await h.advance(20000);
  const [m, ...more] = net.about(NO_STOP);
  assert.strictEqual(more.length, 0);
  assert.match(m.content, /^<@123456789012345678> \*\*SPY 690 Call has no working stop: IB Gateway is disconnected\.\*\* Bought at \$2\.00, stop \$1\.50\. Last bid \$2\.10 at 11:00 ET\..*timed sale at 15:50 ET/);
  assert.deepStrictEqual(m.allowed_mentions, { users: [USER] });
  await h.advance(300000);
  assert.strictEqual(net.about(NO_STOP).length, 2, 'repeats every 5 minutes');
  h.ib.api.emit('connected'); await trade(h, 10000);
  assert.strictEqual(net.about(/prices are back for SPY 690 Call/).length, 1);
  assert.strictEqual(h.snaptrade.sells.length, 0, 'nothing is sold');
});

scenario('a quick reconnect sends nothing', async (h, net) => {
  await h.openPosition(); await trade(h, 10000);
  h.ib.api.emit('disconnected'); await h.advance(3000);
  h.ib.api.emit('connected'); await trade(h, 60000);
  assert.strictEqual(net.about(/no working stop|prices are back/).length, 0);
});

scenario('every open trade gets its own message', async (h, net) => {
  await h.openPosition(); await h.openPosition({ ticker: 'IWM', dir: 'SHORT', strike: 248 });
  await trade(h, 5000);
  await h.advance(75000); // prices simply stop
  assert.strictEqual(net.about(/SPY 690 Call has no working stop: no live prices/).length, 1);
  assert.strictEqual(net.about(/IWM 248 Put has no working stop: no live prices/).length, 1);
});

scenario('a message that fails to send is retried', async (h, net) => {
  await h.openPosition(); await trade(h, 5000);
  h.ib.api.connect = () => {}; h.ib.api.emit('disconnected');
  await h.advance(15000); net.failNext = 2;
  await h.advance(40000);
  assert.strictEqual(net.about(NO_STOP).length, 1);
});

scenario('outside monitor is pinged once a minute', async (h, net) => {
  await h.advance(180000);
  assert.ok(net.pings >= 3 && net.pings <= 4, `${net.pings} pings`);
});

scenario('watchdog: stopped executor with an open trade', async (h, net) => {
  await h.openPosition();
  const { createWatchdog } = require('./watchdog');
  const calls = [];
  const send = { alert: (m) => calls.push(['info', m]), urgent: async (m) => { calls.push(['urgent', m]); return send.up; }, up: false };
  const dog = createWatchdog({ dataDir: h.dataDir, send });
  const beat = (ageMs) => fs.writeFileSync(path.join(h.dataDir, 'heartbeat'), new Date(Date.now() - ageMs).toISOString());
  await h.advance(130000, 5000); await dog.check();
  assert.deepStrictEqual(calls, [], 'quiet while the executor beats');

  beat(130000); await dog.check(); await dog.check();
  assert.strictEqual(calls.length, 2, 'undelivered: tried again at once');
  assert.match(calls[0][1], /has stopped[\s\S]*- SPY 690 Call: bought at \$2\.00, stop was \$1\.50\./);
  send.up = true; await dog.check(); await dog.check();
  assert.strictEqual(calls.length, 3, 'delivered: waits before repeating');

  const s = h.state(); s.open[0].exitInFlight = true; h.writeState(s);
  await h.advance(301000, 5000); beat(130000); await dog.check();
  assert.match(calls[3][1], /a sell may already be in/);

  beat(0); await dog.check(); await dog.check();
  assert.deepStrictEqual(calls.slice(4), [['info', 'Executor is running again.']]);

  s.open = []; h.writeState(s); beat(130000); await dog.check(); await dog.check();
  assert.strictEqual(calls.length, 6, 'no open trade: said once');
  assert.strictEqual(calls[5][0], 'info');

  beat(0); await dog.check(); calls.length = 0;
  fs.writeFileSync(path.join(h.dataDir, 'state.json'), '{broken'); beat(130000); await dog.check();
  assert.match(calls[0][1], /can't be read/);
  await settle();
});
