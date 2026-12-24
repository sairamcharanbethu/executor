'use strict';
/*
 * Underlying-level exit rules, shared by live trading (executor.js) and
 * the offline comparison (tune-exits.js) so both use the same maths.
 * Pure, no I/O. Input is completed 1-minute bars of the ETF itself:
 * [{ t: ms at bar start, o, h, l, c, v }].
 *
 *  spot  1m close at least `bp` basis points against the trade, measured
 *        from the last 1m close before entry (live: the fill; offline: the
 *        signal, since recorded signals have no fill).
 *  vwap  1m close on the wrong side of session VWAP. Applies only when
 *        the trade was entered on the right side of it.
 */
const { etMinutes, dayKey } = require('./exit-logic');

const BAR_MS = 60000;
const OPEN_MINUTES = 9 * 60 + 30;

function sessionBars(bars) {
  return (bars || []).filter(b => {
    const m = etMinutes(new Date(b.t));
    return m >= OPEN_MINUTES && m < 960 && b.c > 0;
  }).sort((a, b) => a.t - b.t);
}

// Session VWAP through each bar (typical price x volume); null until volume.
function vwapSeries(bars) {
  let pv = 0; let vol = 0;
  return bars.map(b => {
    const v = b.v > 0 ? b.v : 0;
    pv += ((b.h + b.l + b.c) / 3) * v; vol += v;
    return vol > 0 ? pv / vol : null;
  });
}

const isBullish = (signal) => signal.dir === 'LONG' || signal.cp === 'CALL';
const toMs = (t) => (typeof t === 'number' ? t : new Date(t).getTime());

// Index of the last bar completed by the signal, or -1.
function entryIndex(bars, signalMs) {
  let idx = -1;
  for (let i = 0; i < bars.length; i++) if (bars[i].t + BAR_MS <= signalMs) idx = i;
  return idx;
}

function spotStopLevel(entrySpot, bullish, bp) {
  return entrySpot * (1 + (bullish ? -1 : 1) * bp / 10000);
}
const beyond = (close, level, bullish) => (bullish ? close <= level : close >= level);
const wrongSide = (close, level, bullish) => (bullish ? close < level : close > level);

/*
 * Live decision from the latest completed bar.
 * pos: { fillConfirmedAt, entryTime (signal time), dir, cp, day }
 * The move is measured from the fill, not the signal: if the ETF had already
 * dropped before a late fill, the trade must not be sold the moment it opens.
 * bars: completed bars; cfg: { spotStopBp, vwapExit }
 * Returns { exit: null|'underlying-stop'|'vwap-break', blind: null|reason,
 *           entrySpot, spot, stopLevel, vwap }.
 * blind = the rules could not be evaluated. That never causes an exit:
 * the option stop, trail and force-exit keep protecting the position.
 */
const FRESH_MS = 90000; // latest bar must have closed within this
function decideUnderlyingExit(pos, bars, now, cfg) {
  const out = { exit: null, blind: null, entrySpot: null, spot: null, stopLevel: null, vwap: null };
  const bs = sessionBars(bars).filter(b => dayKey(new Date(b.t)) === pos.day);
  const last = bs.length - 1;
  if (last < 0) return { ...out, blind: 'no bars' };
  const nowMs = now.getTime();
  if (nowMs - (bs[last].t + BAR_MS) > FRESH_MS) return { ...out, blind: 'stale bars' };
  out.spot = bs[last].c;
  const bullish = isBullish(pos);
  const entryMs = toMs(pos.fillConfirmedAt || pos.entryTime);
  const entry = entryIndex(bs, entryMs);
  if (entry < 0) return { ...out, blind: 'no bar before entry' };
  // A gap just before the fill would measure the move from an old price.
  if (entryMs - (bs[entry].t + BAR_MS) > FRESH_MS) return { ...out, blind: 'gap before entry' };
  out.entrySpot = bs[entry].c;
  if (cfg.spotStopBp > 0) out.stopLevel = spotStopLevel(out.entrySpot, bullish, cfg.spotStopBp);
  let vwapApplies = false;
  if (cfg.vwapExit) {
    // VWAP is only right with every minute since the open.
    const complete = etMinutes(new Date(bs[0].t)) === OPEN_MINUTES
      && bs.length === (bs[last].t - bs[0].t) / BAR_MS + 1;
    if (!complete) out.blind = 'VWAP bars incomplete';
    else {
      const vwap = vwapSeries(bs);
      out.vwap = vwap[last];
      vwapApplies = vwap[entry] != null && !wrongSide(bs[entry].c, vwap[entry], bullish);
    }
  }
  if (last <= entry) return out; // nothing has closed since the entry reference
  if (out.stopLevel != null && beyond(out.spot, out.stopLevel, bullish)) out.exit = 'underlying-stop';
  else if (vwapApplies && wrongSide(out.spot, out.vwap, bullish)) out.exit = 'vwap-break';
  return out;
}

// UNDERLYING_STOP_BP: 0/blank = off. Out-of-range values are refused, not
// clamped: 0.15 typed as a percentage would sell on the first small tick.
const STOP_BP_RANGE = [5, 200];
function parseStopBp(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s || Number(s) === 0) return { bp: 0, error: null };
  const bp = Number(s);
  if (!(bp >= STOP_BP_RANGE[0] && bp <= STOP_BP_RANGE[1])) {
    return { bp: 0, error: `UNDERLYING_STOP_BP=${s} ignored: must be ${STOP_BP_RANGE[0]}-${STOP_BP_RANGE[1]} basis points (15 = 0.15%)` };
  }
  return { bp, error: null };
}

module.exports = {
  BAR_MS, sessionBars, vwapSeries, isBullish, toMs, entryIndex, spotStopLevel,
  beyond, wrongSide, decideUnderlyingExit, parseStopBp,
};
