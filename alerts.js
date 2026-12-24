'use strict';
/*
 * Discord webhook alerts (Dec 19, 2026). Env DISCORD_ALERT_WEBHOOK_URL;
 * unset = silent no-op. Never blocks or throws into the trading path.
 * The URL is a secret: never log it.
 *
 * alert():  one attempt, no mention. For information.
 * urgent(): the reader has to act. Retries, and mentions
 *           DISCORD_ALERT_USER_ID (if set) so a phone buzzes.
 * ping():   tells an outside monitor (HEALTHCHECK_URL) we are alive. It
 *           can message when this whole machine or its internet is down.
 */
const URL_ = process.env.DISCORD_ALERT_WEBHOOK_URL || '';
const USER_ID = /^\d{15,22}$/.test((process.env.DISCORD_ALERT_USER_ID || '').trim()) ? process.env.DISCORD_ALERT_USER_ID.trim() : null;
const PING_URL = process.env.HEALTHCHECK_URL || '';
const RETRY_MS = [5000, 15000, 30000];
const lastByKey = new Map();
const warn = (msg) => console.log(`${new Date().toISOString()} [warn] ${msg}`);

function throttled(key, ms) {
  if (!key) return false;
  if (Date.now() - (lastByKey.get(key) || 0) < (ms || 300000)) return true;
  lastByKey.set(key, Date.now());
  return false;
}

// Resolves true once Discord accepted it.
async function post(content, mention) {
  try {
    const r = await fetch(URL_, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `${mention ? `<@${mention}> ` : ''}${content}`.slice(0, 1900),
        allowed_mentions: mention ? { users: [mention] } : { parse: [] },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (r.ok) return true;
    warn(`discord alert HTTP ${r.status}`);
  } catch (e) { warn(`discord alert failed: ${e.message}`); }
  return false;
}

function alert(content, throttleKey, throttleMs) {
  if (!URL_ || throttled(throttleKey, throttleMs)) return;
  post(content, null);
}

async function urgent(content, throttleKey, throttleMs) {
  if (!URL_ || throttled(throttleKey, throttleMs)) return false;
  for (let i = 0; ; i++) {
    if (await post(content, USER_ID)) return true;
    if (i >= RETRY_MS.length) return false;
    await new Promise(r => setTimeout(r, RETRY_MS[i]));
  }
}

function ping() {
  if (!PING_URL || throttled('ping', 60000)) return;
  // The URL identifies the monitor, so it stays out of the log.
  fetch(PING_URL, { signal: AbortSignal.timeout(5000) })
    .then(r => { if (!r.ok) warn(`health check ping HTTP ${r.status}`); })
    .catch(() => warn('health check ping failed'));
}

// 'SPY   261221C00690000' -> 'SPY 690 Call'
function contractName(occ) {
  const m = /^([A-Z]+)\s*\d{6}([CP])(\d{8})$/.exec(String(occ));
  return m ? `${m[1]} ${Number(m[3]) / 1000} ${m[2] === 'C' ? 'Call' : 'Put'}` : String(occ);
}

module.exports = { alert, urgent, ping, contractName, alertsEnabled: !!URL_ };
