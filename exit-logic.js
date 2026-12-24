'use strict';
/*
 * Pure exit-decision logic for live executor positions (Dec 19, 2026).
 * No I/O: executor.js feeds IB bid ticks in, applies the decision.
 *
 * Rules (defaults, env-configurable in executor.js):
 *  - Stop:        bid <= fill * (1 - STOP_PCT)                  [0.25]
 *  - Trail arm:   bid >= fill * (1 + TRAIL_ARM_PCT)             [0.30]
 *  - Trail exit:  once armed, bid <= peakBid - TRAIL_GIVEBACK_PCT * fill
 *                 (giveback in percentage points of entry premium) [0.15]
 *  - Force exit:  at/after FORCE_EXIT_ET (default 15:50 ET) on the
 *                 position's day, or any time after that day. Force exit
 *                 fires even on a bad/stale/missing bid; the caller picks
 *                 the limit from last known bid or entry.
 * Bad data (bid <= 0 / NaN, quote older than staleMs, marketDataType != 1 incl. unknown/null)
 * never triggers stop/trail.
 */

function etMinutes(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const h = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24;
  const m = parseInt(parts.find(p => p.type === 'minute').value, 10);
  return h * 60 + m;
}
function dayKey(date) {
  return date.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
}
function parseForceExitEt(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '15:50').trim());
  if (!m) return 15 * 60 + 50;
  const h = parseInt(m[1], 10), min = parseInt(m[2], 10);
  if (h > 23 || min > 59) return 15 * 60 + 50; // e.g. '25:99' must not disable force-exit
  return h * 60 + min;
}

const DEFAULTS = {
  stopPct: 0.25,
  trailArmPct: 0.30,
  trailGivebackPct: 0.15,
  forceExitMinutes: 15 * 60 + 50,
  staleMs: 10000,
};

/*
 * pos: { fillPrice|entry, peakBid, trailArmed, day, lastBidAt(ms epoch),
 *        dataType }
 * Returns { exit: null|'stop'|'trail'|'force-exit', arm: bool,
 *           peakBid, trailArmed, badData: bool }
 * Caller persists peakBid/trailArmed from the result.
 */
function decideExit(pos, bid, now, cfg) {
  const c = { ...DEFAULTS, ...(cfg || {}) };
  const fill = pos.fillPrice != null ? pos.fillPrice : pos.entry;
  let peakBid = pos.peakBid != null ? pos.peakBid : null;
  let trailArmed = !!pos.trailArmed;
  const out = (exit, badData) => ({ exit, arm: trailArmed && !pos.trailArmed, peakBid, trailArmed, badData: !!badData });

  const today = dayKey(now);
  if (today > pos.day) return out('force-exit', false);
  if (today === pos.day && etMinutes(now) >= c.forceExitMinutes) return out('force-exit', false);

  const badBid = !(typeof bid === 'number' && isFinite(bid) && bid > 0);
  const stale = pos.lastBidAt != null && (now.getTime() - pos.lastBidAt > c.staleMs);
  const badType = pos.dataType !== 1; // null (unknown) is bad data too: never trigger stop/trail until live type confirmed
  if (badBid || stale || badType || !(fill > 0)) return out(null, true);

  if (bid <= fill * (1 - c.stopPct) + 1e-9) return out('stop', false);

  if (!trailArmed && bid >= fill * (1 + c.trailArmPct) - 1e-9) trailArmed = true;
  if (trailArmed) {
    peakBid = peakBid == null ? bid : Math.max(peakBid, bid);
    if (bid <= peakBid - c.trailGivebackPct * fill + 1e-9) return out('trail', false);
  }
  return out(null, false);
}

module.exports = { decideExit, etMinutes, dayKey, parseForceExitEt, DEFAULTS };
