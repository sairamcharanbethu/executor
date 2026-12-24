'use strict';
/*
 * Session-context shadow tagging (Dec 22, 2026, Sai-approved).
 * Backtest (ES proxy, 47 sessions 5m + 2y hourly) found two session
 * filters directionally consistent for breakouts: (1) Asia range wide
 * vs its trailing 20-day median, (2) trade direction agreeing with
 * London's net direction. London acceptance did NOT help.
 * This module only TAGS each genuine signal with those two booleans
 * (plus the raw inputs) into session-YYYY-MM-DD.jsonl so nightly
 * tuning can check whether SAM signals in the combined bucket capture
 * better. Fire-and-forget with timeout and a per-day cache: NEVER
 * delays or blocks the entry path, failures log nulls. Passive:
 * never trades, never gates.
 *
 * Definitions (fixed ET windows, same as the backtest):
 *   Asia   18:00 ET prior evening -> 03:00 ET
 *   London 03:00 ET -> 09:30 ET (net direction = last close vs first open)
 * Source: ES=F 5m bars, Yahoo chart API, 60d (covers trailing median).
 */
const https = require('https');

const TIMEOUT_MS = 5000;
const cache = new Map(); // day -> promise<context|null-ish>

const etFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
// {day:'YYYY-MM-DD', mins: minutes since ET midnight} for a UTC ms time.
function etParts(ms) {
  const parts = {};
  for (const p of etFmt.formatToParts(new Date(ms))) parts[p.type] = p.value;
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    mins: parseInt(parts.hour, 10) * 60 + parseInt(parts.minute, 10),
  };
}
function prevDay(day) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/*
 * Pure: session context for `day` from ES bars
 * [{t:ms,o,h,l,c}]. Asia window = [prevDay 18:00, day 03:00) ET,
 * London = [day 03:00, day 09:30) ET. Trailing median uses Asia
 * ranges of the up-to-20 prior days present in the bars (each prior
 * day needs >=10 Asia bars to count). Returns nulls when data thin.
 */
function computeSessionContext(bars, day) {
  const asiaOf = (d) => {
    const pd = prevDay(d);
    return bars.filter((b) => {
      const p = etParts(b.t);
      return (p.day === pd && p.mins >= 18 * 60) || (p.day === d && p.mins < 3 * 60);
    });
  };
  const rangePct = (bs) => {
    if (bs.length < 10 || !(bs[0].o > 0)) return null;
    const hi = Math.max(...bs.map((b) => b.h));
    const lo = Math.min(...bs.map((b) => b.l));
    return (hi - lo) / bs[0].o * 100;
  };
  const asia = asiaOf(day);
  const asiaRangePct = rangePct(asia);
  const london = bars.filter((b) => {
    const p = etParts(b.t);
    return p.day === day && p.mins >= 3 * 60 && p.mins < 9 * 60 + 30;
  });
  let londonNetPct = null; let londonDir = null;
  if (london.length >= 10 && london[0].o > 0) {
    londonNetPct = (london[london.length - 1].c - london[0].o) / london[0].o * 100;
    londonDir = londonNetPct > 0 ? 'up' : (londonNetPct < 0 ? 'down' : 'flat');
  }
  // Trailing Asia ranges: walk back calendar days, collect valid ones.
  const prior = [];
  let d = day;
  for (let i = 0; i < 45 && prior.length < 20; i++) {
    d = prevDay(d);
    const r = rangePct(asiaOf(d));
    if (r != null) prior.push(r);
  }
  const asiaMedianPct = prior.length >= 5 ? median(prior) : null;
  return {
    day,
    asiaRangePct: asiaRangePct != null ? Math.round(asiaRangePct * 10000) / 10000 : null,
    asiaMedianPct: asiaMedianPct != null ? Math.round(asiaMedianPct * 10000) / 10000 : null,
    asiaPriorDays: prior.length,
    asiaWide: (asiaRangePct != null && asiaMedianPct != null)
      ? asiaRangePct > asiaMedianPct : null,
    londonNetPct: londonNetPct != null ? Math.round(londonNetPct * 10000) / 10000 : null,
    londonDir,
    asiaBars: asia.length,
    londonBars: london.length,
  };
}

// Tag one signal against the day's context. Bullish = LONG/CALL.
function classifySession(meta, ctx) {
  const out = { asiaWide: null, londonAgree: null, sessionBucket: null };
  if (!ctx) return out;
  out.asiaWide = ctx.asiaWide != null ? ctx.asiaWide : null;
  const bullish = meta.dir === 'LONG' || meta.cp === 'CALL';
  if (ctx.londonDir === 'up' || ctx.londonDir === 'down') {
    out.londonAgree = bullish === (ctx.londonDir === 'up');
  }
  if (out.asiaWide != null && out.londonAgree != null) {
    out.sessionBucket = out.asiaWide && out.londonAgree ? 'both'
      : out.asiaWide ? 'asia-wide-only'
        : out.londonAgree ? 'london-agree-only' : 'neither';
  }
  return out;
}

function fetchBars(timeoutMs) {
  return new Promise((resolve) => {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/ES%3DF?range=60d&interval=5m&includePrePost=true';
    let req;
    try {
      req = https.get(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
        timeout: timeoutMs || TIMEOUT_MS,
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; if (body.length > 8e6) req.destroy(); });
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve({ error: `http-${res.statusCode}` });
          try {
            const result = JSON.parse(body).chart.result[0];
            const q = result.indicators.quote[0];
            const bars = [];
            result.timestamp.forEach((ts, i) => {
              const [o, h, l, c] = [q.open[i], q.high[i], q.low[i], q.close[i]];
              if ([o, h, l, c].every((v) => typeof v === 'number' && isFinite(v))) {
                bars.push({ t: ts * 1000, o, h, l, c });
              }
            });
            resolve({ bars });
          } catch (_) { resolve({ error: 'parse' }); }
        });
      });
    } catch (e) { return resolve({ error: String(e.message || e).slice(0, 80) }); }
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.on('error', (e) => resolve({ error: String(e.message || e).slice(0, 80) }));
  });
}

// Per-day cached context; concurrent signals share one fetch. A failed
// fetch is cached only briefly via day rollover (next day refetches);
// within the day, failures log nulls rather than hammering Yahoo.
function getContext(day, fetchFn) {
  if (!cache.has(day)) {
    cache.set(day, (fetchFn || fetchBars)()
      .then((r) => (r.bars ? { ctx: computeSessionContext(r.bars, day) } : { error: r.error || 'empty' }))
      .catch((e) => ({ error: String(e.message || e).slice(0, 80) })));
    // Keep only the latest few days.
    if (cache.size > 4) cache.delete(cache.keys().next().value);
  }
  return cache.get(day);
}

/*
 * Fire-and-forget session tag for one signal. enqueue(file, obj) is
 * the recorder's buffered append. Never throws, never awaited.
 * meta: recMeta {occ,ticker,dir,cp,strike,day,signalTime}
 */
function logSession(meta, opts) {
  const o = opts || {};
  const enqueue = o.enqueue;
  const log = o.log || (() => {});
  const base = {
    occ: meta.occ, ticker: meta.ticker, dir: meta.dir, cp: meta.cp,
    strike: meta.strike, day: meta.day, signalTime: meta.signalTime,
  };
  const write = (ctx, error) => {
    try {
      enqueue(`session-${meta.day}.jsonl`, {
        ...base,
        asiaRangePct: ctx ? ctx.asiaRangePct : null,
        asiaMedianPct: ctx ? ctx.asiaMedianPct : null,
        asiaPriorDays: ctx ? ctx.asiaPriorDays : null,
        londonNetPct: ctx ? ctx.londonNetPct : null,
        londonDir: ctx ? ctx.londonDir : null,
        ...classifySession(meta, ctx),
        error: error || null,
        recordedAt: new Date().toISOString(),
      });
    } catch (e) { log('warn', `session log failed: ${e.message}`); }
  };
  return getContext(meta.day, o.fetchFn)
    .then((r) => { write(r.ctx || null, r.error || null); return !!r.ctx; })
    .catch((e) => { write(null, String(e.message || e).slice(0, 80)); return false; });
}

module.exports = {
  etParts, prevDay, median, computeSessionContext, classifySession,
  logSession, fetchBars, _cache: cache,
};
