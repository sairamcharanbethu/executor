'use strict';
/*
 * Gamma-regime logging (Dec 20, 2026, Sai-approved SHADOW research):
 * at signal time, asynchronously fetch ZeroGEX 0DTE dealer levels for
 * the underlying and log them keyed by occ+signalTime to
 * gamma-YYYY-MM-DD.jsonl, so nightly tuning can correlate outcomes
 * with wall room / gamma flip / net-GEX sign. Fire-and-forget with
 * timeout and a 60s per-symbol cache: NEVER delays or blocks the
 * entry path, failures log nulls. Passive: never trades.
 *
 * Key: ZEROGEX_API_KEY env (host .env passthrough). Unset -> stub
 * mode: logs nulls with reason 'no-api-key'.
 * API: GET https://api.zerogex.io/api/v2/levels/{SYM}?expiration=0dte
 * (0DTE scope per Sai's ZeroGEX rule). Bearer auth.
 */
const https = require('https');

const CACHE_MS = 60000;
const TIMEOUT_MS = 5000;
const cache = new Map(); // symbol -> {at, value|promise}

function num(x) { const v = typeof x === 'number' ? x : parseFloat(x); return isFinite(v) ? v : null; }

// Parse a ZeroGEX v2 levels payload into the fields we log.
function parseLevels(payload) {
  const d = payload && payload.data ? payload.data : payload;
  if (!d || typeof d !== 'object') return null;
  const lv = d.levels || {};
  let netGex = num(d.net_gex_at_spot);
  if (netGex == null && Array.isArray(d.profile)) {
    const sum = d.profile.reduce((a, r) => a + (num(r && r.net_gex) || 0), 0);
    netGex = d.profile.length ? sum : null;
  }
  return {
    spot: num(d.spot),
    callWall: num(lv.call_wall),
    putWall: num(lv.put_wall),
    gammaFlip: num(lv.gamma_flip),
    maxPain: num(lv.max_pain),
    netGex,
    expiration: d.expiration || null,
    asOf: d.as_of || null,
    ageSeconds: num(d.age_seconds),
  };
}

function fetchLevels(symbol, apiKey, timeoutMs) {
  return new Promise((resolve) => {
    const url = `https://api.zerogex.io/api/v2/levels/${encodeURIComponent(symbol)}?strikes=40&expiration=0dte`;
    let req;
    try {
      req = https.get(url, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'User-Agent': 'curl/8.5.0' },
        timeout: timeoutMs || TIMEOUT_MS,
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve({ error: `http-${res.statusCode}` });
          try { resolve({ levels: parseLevels(JSON.parse(body)) }); }
          catch (_) { resolve({ error: 'parse' }); }
        });
      });
    } catch (e) { return resolve({ error: String(e.message || e).slice(0, 80) }); }
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.on('error', (e) => resolve({ error: String(e.message || e).slice(0, 80) }));
  });
}

// Cached fetch; concurrent signals share one in-flight request.
function getLevels(symbol, apiKey, nowFn) {
  const now = (nowFn || Date.now)();
  const hit = cache.get(symbol);
  if (hit && now - hit.at < CACHE_MS) return hit.promise;
  const promise = fetchLevels(symbol, apiKey);
  cache.set(symbol, { at: now, promise });
  return promise;
}

/*
 * Classify a signal against gamma levels.
 * meta: {dir:'LONG'|'SHORT', cp:'CALL'|'PUT'}
 * Bullish = LONG/CALL (room to call wall above), bearish = SHORT/PUT
 * (room to put wall below). intoWall: wall in trade direction within
 * 0.3% of spot or already beyond it. flipAligned: LONG above flip /
 * SHORT below flip. Returns nulls when data missing.
 */
function classifyGamma(meta, levels) {
  const out = {
    wallRoom: null, wallRoomPct: null, intoWall: null,
    spotVsFlip: null, flipAligned: null, gammaSign: null,
  };
  if (!levels || levels.spot == null) return out;
  const bullish = meta.dir === 'LONG' || meta.cp === 'CALL';
  const wall = bullish ? levels.callWall : levels.putWall;
  if (wall != null) {
    out.wallRoom = bullish ? wall - levels.spot : levels.spot - wall;
    out.wallRoomPct = out.wallRoom / levels.spot;
    out.intoWall = out.wallRoomPct <= 0.003;
  }
  if (levels.gammaFlip != null) {
    out.spotVsFlip = levels.spot >= levels.gammaFlip ? 'above' : 'below';
    out.flipAligned = bullish ? out.spotVsFlip === 'above' : out.spotVsFlip === 'below';
  }
  if (levels.netGex != null && levels.netGex !== 0) {
    out.gammaSign = levels.netGex > 0 ? 'positive' : 'negative';
  }
  return out;
}

/*
 * Fire-and-forget gamma log for one signal. enqueue(file, obj) is the
 * recorder's buffered append. Never throws, never awaited by caller.
 * meta: recMeta {occ,ticker,dir,cp,strike,day,signalTime}
 */
function logGamma(meta, opts) {
  const o = opts || {};
  const enqueue = o.enqueue;
  const log = o.log || (() => {});
  const apiKey = (o.apiKey != null ? o.apiKey : process.env.ZEROGEX_API_KEY || '').trim();
  const base = {
    occ: meta.occ, ticker: meta.ticker, dir: meta.dir, cp: meta.cp,
    strike: meta.strike, day: meta.day, signalTime: meta.signalTime,
    scope: '0dte',
  };
  const write = (levels, error) => {
    try {
      enqueue(`gamma-${meta.day}.jsonl`, {
        ...base,
        spot: levels ? levels.spot : null,
        callWall: levels ? levels.callWall : null,
        putWall: levels ? levels.putWall : null,
        gammaFlip: levels ? levels.gammaFlip : null,
        maxPain: levels ? levels.maxPain : null,
        netGex: levels ? levels.netGex : null,
        expiration: levels ? levels.expiration : null,
        asOf: levels ? levels.asOf : null,
        ageSeconds: levels ? levels.ageSeconds : null,
        ...classifyGamma(meta, levels),
        error: error || null,
        recordedAt: new Date().toISOString(),
      });
    } catch (e) { log('warn', `gamma log failed: ${e.message}`); }
  };
  if (!apiKey) { write(null, 'no-api-key'); return Promise.resolve(false); }
  const symbol = meta.ticker; // SPY/QQQ/IWM/SPX as-is
  return getLevels(symbol, apiKey, o.nowFn)
    .then((r) => { write(r.levels || null, r.error || (r.levels ? null : 'empty')); return !!r.levels; })
    .catch((e) => { write(null, String(e.message || e).slice(0, 80)); return false; });
}

module.exports = { parseLevels, classifyGamma, logGamma, fetchLevels, _cache: cache };
