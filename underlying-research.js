'use strict';
/*
 * Offline-only exit ideas for tune-exits.js: 9/21 EMA, RSI, support and
 * resistance. Nothing here is loaded by live trading. Pure, no I/O.
 *
 * No look-ahead: levels and indicator readings use only bars completed by
 * the moment they are read. `prior` is the previous session's 1m bars; it
 * supplies yesterday's high/low and warms up the indicators. A rule that
 * was already against the trade at entry, or lacks data, is inapplicable.
 */
const { BAR_MS, sessionBars, isBullish, toMs, wrongSide } = require('./underlying');
const { etMinutes } = require('./exit-logic');

const RESEARCH_VARIANTS = [
  { id: 'ema9x21-1m', kind: 'ema', tf: 1 },
  { id: 'ema9x21-5m', kind: 'ema', tf: 5 },
  { id: 'rsi14-cross50-5m', kind: 'rsi', tf: 5 },
  { id: 'support-resistance-break', kind: 'level-break', source: 'price' },
  { id: 'gamma-level-break', kind: 'level-break', source: 'gamma' },
  { id: 'next-level-target', kind: 'level-target', source: 'price' },
];
const MIN_LEVEL_GAP = 0.0005; // ignore levels within 5bp of entry: noise

// 1m bars -> completed tf-minute closes [{ end, c }], aligned to the hour.
function closes(bars, tf) {
  const size = tf * BAR_MS;
  const out = [];
  bars.forEach((b, i) => {
    const end = Math.floor(b.t / size) * size + size;
    const next = bars[i + 1];
    const lastInBucket = next ? next.t >= end : b.t + BAR_MS >= end;
    if (lastInBucket) out.push({ end, c: b.c });
  });
  return out;
}

// Seeded with the simple average of the first n values; null before that.
function ema(values, n) {
  const k = 2 / (n + 1); let prev = null;
  return values.map((v, i) => {
    if (i < n - 1) return null;
    prev = prev == null ? values.slice(0, n).reduce((a, x) => a + x, 0) / n : v * k + prev * (1 - k);
    return prev;
  });
}

// Wilder RSI; null until n changes are available.
function rsi(values, n) {
  let up = 0; let down = 0;
  return values.map((v, i) => {
    if (i === 0) return null;
    const d = v - values[i - 1];
    const u = Math.max(d, 0); const w = Math.max(-d, 0);
    if (i <= n) { up += u / n; down += w / n; if (i < n) return null; }
    else { up = (up * (n - 1) + u) / n; down = (down * (n - 1) + w) / n; }
    return up + down === 0 ? 50 : 100 * up / (up + down);
  });
}

// Levels already known at the signal: previous day's high/low, and the
// first 30 minutes' range once those 30 minutes are over.
function priceLevels(known, prior) {
  const out = [];
  const range = (bs) => { if (bs.length) out.push(Math.max(...bs.map(b => b.h)), Math.min(...bs.map(b => b.l))); };
  range(prior);
  const last = known[known.length - 1];
  if (etMinutes(new Date(last.t + BAR_MS)) >= 600) range(known.filter(b => etMinutes(new Date(b.t)) < 600));
  return out;
}
function gammaLevels(gamma) {
  if (!gamma || gamma.error) return [];
  return [gamma.callWall, gamma.putWall, gamma.gammaFlip].filter(x => x > 0);
}

// Same return shape as underlyingTrigger in tune-exits.js.
function researchTrigger(signal, bars, prior, variant) {
  const today = sessionBars(bars);
  const before = sessionBars(prior);
  const sigMs = toMs(signal.signalTime);
  const known = today.filter(b => b.t + BAR_MS <= sigMs);
  if (!known.length) return null;
  const entrySpot = known[known.length - 1].c;
  const bullish = isBullish(signal);
  const none = { inapplicable: true, entrySpot };

  if (variant.kind === 'level-break' || variant.kind === 'level-target') {
    const levels = variant.source === 'gamma' ? gammaLevels(signal.gamma) : priceLevels(known, before);
    const against = variant.kind === 'level-break';
    const below = against === bullish; // a call's support, or a put's target
    const side = levels.filter(l => (below ? l < entrySpot * (1 - MIN_LEVEL_GAP) : l > entrySpot * (1 + MIN_LEVEL_GAP)));
    if (!side.length) return none;
    const level = below ? Math.max(...side) : Math.min(...side);
    const hit = today.slice(known.length).find(b => (below ? b.c < level : b.c > level));
    return hit ? { triggerTime: hit.t + BAR_MS, entrySpot, triggerSpot: hit.c, level } : { entrySpot, level };
  }

  const series = [...closes(before, variant.tf), ...closes(today, variant.tf)];
  const values = series.map(s => s.c);
  let line; let ref;
  if (variant.kind === 'ema') { line = ema(values, 9); ref = ema(values, 21); }
  else { line = rsi(values, 14); ref = values.map(() => 50); }
  let entry = -1;
  series.forEach((s, i) => { if (s.end <= sigMs) entry = i; });
  if (entry < 0 || line[entry] == null || ref[entry] == null || wrongSide(line[entry], ref[entry], bullish)) return none;
  for (let i = entry + 1; i < series.length; i++) {
    if (wrongSide(line[i], ref[i], bullish)) return { triggerTime: series[i].end, entrySpot, triggerSpot: series[i].c };
  }
  return { entrySpot };
}

module.exports = { RESEARCH_VARIANTS, researchTrigger, closes, ema, rsi, priceLevels };
