'use strict';
/*
 * Messages Discord when the executor stops. Run it as its own process or
 * container on the same DATA_DIR (read-only is enough):
 *   node watchdog.js
 * It reads the heartbeat file the executor's poll loop writes every 5s, so
 * it also catches a process that is up but stuck. It never trades.
 * It can't report its own machine going down: see HEALTHCHECK_URL.
 */
const fs = require('fs');
const path = require('path');
const { dayKey, etMinutes } = require('./exit-logic');
const { closeMinutesFor } = require('./market-hours');
const { alert, urgent, contractName, alertsEnabled } = require('./alerts');

const DOWN_MS = 120000; // slow broker calls can hold the loop for a while
const REPEAT_MS = 300000;
const usd = (v) => `$${Number(v).toFixed(2)}`;

function createWatchdog({ dataDir, stopPct = 0.25, manualExits = false, send = { alert, urgent } }) {
  const startedAt = Date.now();
  let down = false; let lastUrgent = 0; let sending = false;

  function lastBeat() {
    try { return new Date(fs.readFileSync(path.join(dataDir, 'heartbeat'), 'utf8').trim()).getTime() || 0; }
    catch (_) { return 0; }
  }
  // Real positions that can still be sold today; null if unreadable.
  function positions() {
    let text;
    try { text = fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'); }
    catch (e) { return e.code === 'ENOENT' ? [] : null; }
    const now = new Date(); const today = dayKey(now);
    if (etMinutes(now) >= closeMinutesFor(today)) return [];
    try { return (JSON.parse(text).open || []).filter(p => p.mode === 'live' && p.day === today); }
    catch (_) { return null; }
  }
  function describe(p) {
    const name = contractName(p.occ);
    if (p.exitInFlight) return `- ${name}: a sell may already be in. Check your orders before selling again.`;
    if (!p.entryConfirmed) return `- ${name}: the buy may or may not have filled.`;
    const fill = p.fillPrice != null ? p.fillPrice : p.entry;
    return `- ${name}: bought at ${usd(fill)}, stop was ${usd(fill * (1 - stopPct))}.`;
  }

  async function check() {
    if (sending) return;
    const now = Date.now();
    // After our own start, give the executor the same time to come up.
    if (now - Math.max(lastBeat(), startedAt) <= DOWN_MS) {
      if (down) send.alert('Executor is running again.');
      down = false; lastUrgent = 0;
      return;
    }
    const open = manualExits ? [] : positions();
    const first = !down; down = true;
    if (open && !open.length) {
      if (first) send.alert('Executor has stopped. New alerts won\'t be traded until it is running again.');
      return;
    }
    if (now - lastUrgent < REPEAT_MS) return;
    sending = true;
    try {
      const sent = await send.urgent(open
        ? `**Executor has stopped and nothing is protecting your open trades.** The stop, the trail and the timed sale are all off. Close these in Wealthsimple:\n${open.map(describe).join('\n')}`
        : '**Executor has stopped and its list of open trades can\'t be read.** Check Wealthsimple for open options and close them there.');
      if (sent) lastUrgent = now; // otherwise try again on the next check
    } finally { sending = false; }
  }
  return { check };
}

if (require.main === module) {
  if (!alertsEnabled) { console.error('watchdog: DISCORD_ALERT_WEBHOOK_URL is not set, nothing to send to'); process.exit(1); }
  const dog = createWatchdog({
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
    stopPct: parseFloat(process.env.STOP_PCT || '0.25'),
    manualExits: process.env.ENTRY_ONLY === '1',
  });
  console.log(`${new Date().toISOString()} [info] watchdog started`);
  setInterval(() => dog.check().catch(e => console.log(`${new Date().toISOString()} [warn] watchdog: ${e.message}`)), 15000);
}

module.exports = { createWatchdog };
