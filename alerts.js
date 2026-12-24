'use strict';
/*
 * Discord webhook alerts (Dec 19, 2026). Env DISCORD_ALERT_WEBHOOK_URL;
 * unset = silent no-op. Fire-and-forget with timeout; never blocks or
 * throws into the trading path. The URL is a secret: never log it.
 */
const URL_ = process.env.DISCORD_ALERT_WEBHOOK_URL || '';
const lastByKey = new Map();

function alert(content, throttleKey, throttleMs) {
  if (!URL_) return;
  if (throttleKey) {
    const last = lastByKey.get(throttleKey) || 0;
    if (Date.now() - last < (throttleMs || 300000)) return;
    lastByKey.set(throttleKey, Date.now());
  }
  const body = JSON.stringify({ content: String(content).slice(0, 1900), allowed_mentions: { parse: [] } });
  fetch(URL_, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(5000),
  }).then(r => {
    if (!r.ok) console.log(`${new Date().toISOString()} [warn] discord alert HTTP ${r.status}`);
  }).catch(e => {
    console.log(`${new Date().toISOString()} [warn] discord alert failed: ${e.message}`);
  });
}

module.exports = { alert, alertsEnabled: !!URL_ };
