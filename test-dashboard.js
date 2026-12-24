'use strict';
/* Runs the dashboard's own page script on the real /api/status of an
 * executor with mocked brokers. No browser needed. */
const test = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const { Harness } = require('./order-flow-harness');
const { HTML } = require('./dashboard');

const script = HTML.match(/<script>([\s\S]*)<\/script>/)[1];

// Load the page once per reply; a reply of null is a failed request.
async function show(...replies) {
  const els = {}; let next;
  const page = vm.createContext({
    Date, Intl, AbortSignal: { timeout() {} },
    document: { body: {}, getElementById: id => (els[id] ||= { innerHTML: '', textContent: '' }) },
    fetch: async () => {
      const s = replies.shift();
      if (!s) throw new Error('unreachable');
      return { ok: true, json: async () => s };
    },
    setTimeout: (fn) => { next = fn; },
  });
  let run = () => vm.runInContext(script, page);
  while (replies.length) { run(); for (let i = 0; i < 20; i++) await Promise.resolve(); run = next; }
  return Object.assign(id => (els[id] ? els[id].innerHTML : ''), { body: page.document.body });
}

test('dashboard shows the real status correctly', async (t) => {
  const h = new Harness();
  try {
    await h.boot();
    await h.openPosition();
    h.ib.bid(2.10); await h.advance(1000);
    const status = async () => (await h.request('GET', '/api/status')).body;
    const s = await status();
    const change = (fn) => { const c = structuredClone(s); fn(c); return c; };

    await t.test('open live position with its stop and trail', async () => {
      const page = await show(s);
      assert.match(page('mode'), /LIVE · real money/);
      assert.match(page('positions'), /SPY 690 Call[\s\S]*\+5\.0%[\s\S]*Sells at \$1\.50 \(stop\)[\s\S]*Trail starts \$2\.60/);
      assert.match(page('stats'), /\+\$10\.00/);
      assert.match(page('events'), /Entry filled SPY 690 Call @ \$2\.00/);
      assert.strictEqual(page('problems').includes('Problem:'), false);
    });

    await t.test('several live price feeds are healthy', async () => {
      const page = await show(change(c => { c.ib.subscriptions = [{ dataType: 1 }, { dataType: 1 }]; }));
      assert.match(page('system'), /class="num ok">2 live/);
    });

    await t.test('kill switch does not hide open real positions', async () => {
      const page = await show(change(c => { c.killSwitch = true; c.mode = 'shadow'; }));
      assert.match(page('mode'), /HALTED · real positions open/);
      assert.match(page('problems'), /their exits still run/);
    });

    await t.test('warns when the stop has no usable price', async () => {
      for (const [fn, why] of [
        [c => { c.ib.ibConnected = false; }, /disconnected/],
        [c => { c.open[0].dataType = 3; }, /delayed or frozen/],
        [c => { c.open[0].lastBidAt -= 90000; }, /last price was 2m ago/],
      ]) {
        const page = await show(change(fn));
        assert.match(page('problems'), /stop and trail can’t trigger/);
        assert.match(page('positions'), why);
      }
    });

    await t.test('losses, unsafe text and lost connection', async () => {
      const bad = change(c => { c.today.pnl = -96; c.recentEvents = [{ at: c.startedAt, event: 'skip', summary: 'Skip <img src=x>' }]; });
      const page = await show(bad, null);
      assert.match(page('stats'), /class="v num bad">−\$96\.00/);
      assert.strictEqual(page('events').includes('<img'), false);
      assert.match(page('conn'), /may be out of date/);
      assert.strictEqual(page.body.className, 'stale');
    });
  } finally { await h.close(); }
});
