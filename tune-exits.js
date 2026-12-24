'use strict';
/*
 * Nightly exit-parameter tuning (Dec 20, 2026): grid-search stop /
 * trail-arm / giveback (and hard-TP variants) over recorded SAM signal
 * bid paths (recorder.js: signals-*.jsonl + bidpaths-*.jsonl in the
 * executor data dir). Passive research only — never trades, never
 * changes executor config; output is a ranked report for Sai to decide.
 *
 * Usage: node tune-exits.js [dataDir] [--json] [--sequencing]
 *        [--all-signals] [--slippage 0.03]
 * Default dataDir: $DATA_DIR or /app/data (image) / ./data locally.
 * Entry assumed at signal ask + slippage (default $0.03, executor
 * limit); sensitivity at ask+0 reported for current params.
 * Default: first signal per contract per day (duplicate-contract
 * signals share one bid path; --all-signals simulates every signal).
 * Bars fallback: bars-YYYY-MM-DD.jsonl lines {occ,t,bid} or
 * {occ,bars:[{t,bid|close}]} are used for signals with no tick path.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { trailGiveback, timeStopHit } = require('./exit-logic');
const { forceExitMinutesFor } = require('./market-hours');
const { BAR_MS, sessionBars, vwapSeries, isBullish, toMs, entryIndex, spotStopLevel, beyond, wrongSide } = require('./underlying');
const { RESEARCH_VARIANTS, researchTrigger } = require('./underlying-research');

const FORCE_EXIT_MINUTES = 15 * 60 + 50; // 15:50 ET
const CURRENT = { stopPct: 0.25, armPct: 0.30, givebackPp: 0.15, gainPct: 0, hardTpPct: null };
// Scaled-trail candidates: current rules, but give back this share of the
// peak gain once that exceeds the flat 15pp (TRAIL_GIVEBACK_GAIN_PCT).
const GAIN_PCTS = [0.25, 0.33, 0.50];
// Time-stop candidates: current rules, plus selling a trade that is not in
// profit this many minutes after entry (TIME_STOP_MINUTES).
const TIME_STOPS = [10, 20, 30, 45];
const GRID = {
  stopPct: [0.15, 0.20, 0.25, 0.30, 0.35, 0.40, 0.50],
  armPct: [0.20, 0.30, 0.40, 0.50, 0.60],
  givebackPp: [0.10, 0.15, 0.20, 0.25],
  hardTpPct: [0.60],
};

const etFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hour12: false,
});
function etMinutes(date) {
  const parts = etFmt.formatToParts(date);
  const h = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24;
  const m = parseInt(parts.find(p => p.type === 'minute').value, 10);
  return h * 60 + m;
}
const round2 = (x) => { const v = Math.round(x * 100) / 100; return v === 0 ? 0 : v; };

/*
 * Simulate one signal over its bid path.
 * signal: {signalTime(ISO|ms), signalAsk, ...}
 * ticks: [{t(ms), bid}] sorted ascending (bad bids ignored).
 * params: {stopPct, armPct, givebackPp, hardTpPct|null, slippage}
 * Returns {exitPrice, exitTime, reason, pnl, peakBid} or null when
 * there is no usable tick at/after the signal.
 * Exit price = triggering tick bid (market sell assumption; recorded
 * ticks are throttled to 1/sec so intra-second moves are unseen).
 */
function simulateSignal(signal, ticks, params) {
  const p = { ...CURRENT, slippage: 0.03, ...(params || {}) };
  const entry = p.entryPrice != null ? p.entryPrice : signal.signalAsk + p.slippage;
  if (!(entry > 0) || !ticks || !ticks.length) return null;
  const sigMs = p.entryTime != null ? p.entryTime
    : (typeof signal.signalTime === 'number'
      ? signal.signalTime : new Date(signal.signalTime).getTime());
  let peakBid = null;
  let armed = false;
  let last = null;
  const forceMins = forceExitMinutesFor(signal.day, FORCE_EXIT_MINUTES);
  for (const tick of ticks) {
    if (tick.t < sigMs) continue;
    if (!(tick.bid > 0)) continue;
    last = tick;
    const mins = tick.etMinutes != null ? tick.etMinutes : etMinutes(new Date(tick.t));
    if (mins >= forceMins) {
      return { exitPrice: tick.bid, exitTime: tick.t, reason: 'force-exit', pnl: round2((tick.bid - entry) * 100), peakBid };
    }
    if (tick.bid <= entry * (1 - p.stopPct) + 1e-9) {
      return { exitPrice: tick.bid, exitTime: tick.t, reason: 'stop', pnl: round2((tick.bid - entry) * 100), peakBid };
    }
    if (p.hardTpPct != null && tick.bid >= entry * (1 + p.hardTpPct) - 1e-9) {
      return { exitPrice: tick.bid, exitTime: tick.t, reason: 'hard-tp', pnl: round2((tick.bid - entry) * 100), peakBid };
    }
    if (p.hardTpPct == null) {
      if (!armed && tick.bid >= entry * (1 + p.armPct) - 1e-9) armed = true;
      if (armed) {
        peakBid = peakBid == null ? tick.bid : Math.max(peakBid, tick.bid);
        if (tick.bid <= peakBid - trailGiveback(entry, peakBid, p.givebackPp, p.gainPct) + 1e-9) {
          return { exitPrice: tick.bid, exitTime: tick.t, reason: 'trail', pnl: round2((tick.bid - entry) * 100), peakBid };
        }
      }
    } else {
      peakBid = peakBid == null ? tick.bid : Math.max(peakBid, tick.bid);
    }
    if (timeStopHit({ heldMs: tick.t - sigMs, bid: tick.bid, fill: entry, trailArmed: armed, minutes: p.timeStopMin })) {
      return { exitPrice: tick.bid, exitTime: tick.t, reason: 'time-stop', pnl: round2((tick.bid - entry) * 100), peakBid };
    }
  }
  if (!last) return null;
  return { exitPrice: last.bid, exitTime: last.t, reason: 'end-of-data', pnl: round2((last.bid - entry) * 100), peakBid };
}

// Aggregate simulated results (nulls excluded, counted separately).
function summarize(results) {
  const rs = results.filter(Boolean);
  const wins = rs.filter(r => r.pnl > 0);
  const losses = rs.filter(r => r.pnl < 0);
  let cum = 0, peak = 0, maxDd = 0;
  for (const r of rs) { cum += r.pnl; peak = Math.max(peak, cum); maxDd = Math.min(maxDd, cum - peak); }
  return {
    trades: rs.length,
    wins: wins.length,
    winPct: rs.length ? Math.round(1000 * wins.length / rs.length) / 10 : null,
    totalPnl: round2(rs.reduce((a, r) => a + r.pnl, 0)),
    avgWin: wins.length ? round2(wins.reduce((a, r) => a + r.pnl, 0) / wins.length) : null,
    avgLoss: losses.length ? round2(losses.reduce((a, r) => a + r.pnl, 0) / losses.length) : null,
    maxDrawdown: round2(maxDd),
    noData: results.length - rs.length,
  };
}

/*
 * Optional risk sequencing over chronological per-signal results:
 * two losing trades ends the day; same direction failing twice
 * closes that direction. Input items: {day, dir, result|null}.
 * Returns {taken: [...results], skippedByRisk: n}.
 */
function applySequencing(items) {
  const byDay = new Map();
  const taken = [];
  let skippedByRisk = 0;
  for (const item of items) {
    if (!item.result) continue;
    if (!byDay.has(item.day)) byDay.set(item.day, { losses: 0, dirLosses: {} });
    const st = byDay.get(item.day);
    if (st.losses >= 2 || (st.dirLosses[item.dir] || 0) >= 2) { skippedByRisk++; continue; }
    taken.push(item.result);
    if (item.result.pnl < 0) {
      st.losses++;
      st.dirLosses[item.dir] = (st.dirLosses[item.dir] || 0) + 1;
    }
  }
  return { taken, skippedByRisk };
}

function paramLabel(p) {
  return p.hardTpPct != null
    ? `stop${Math.round(p.stopPct * 100)}/hardTP+${Math.round(p.hardTpPct * 100)}`
    : `stop${Math.round(p.stopPct * 100)}/arm+${Math.round(p.armPct * 100)}/gb${Math.round(p.givebackPp * 100)}pp${p.gainPct > 0 ? `|${Math.round(p.gainPct * 100)}%gain` : ''}${p.timeStopMin > 0 ? `|${p.timeStopMin}m` : ''}`;
}
function isCurrent(p) {
  return p.hardTpPct == null && p.stopPct === CURRENT.stopPct
    && p.armPct === CURRENT.armPct && p.givebackPp === CURRENT.givebackPp
    && !(p.gainPct > 0) && !(p.timeStopMin > 0);
}

function gridParams() {
  const out = [];
  for (const stopPct of GRID.stopPct)
    for (const armPct of GRID.armPct)
      for (const givebackPp of GRID.givebackPp)
        out.push({ stopPct, armPct, givebackPp, hardTpPct: null });
  for (const gainPct of GAIN_PCTS) out.push({ ...CURRENT, gainPct });
  for (const timeStopMin of TIME_STOPS) out.push({ ...CURRENT, timeStopMin });
  for (const stopPct of GRID.stopPct)
    for (const hardTpPct of GRID.hardTpPct)
      out.push({ stopPct, armPct: null, givebackPp: null, hardTpPct });
  return out;
}

/*
 * Run the grid. entries: [{signal, ticks}] chronological.
 * Returns ranked rows [{params,label,current,summary,byTicker}].
 */
function runGrid(entries, opts) {
  const slippage = opts && opts.slippage != null ? opts.slippage : 0.03;
  const sequencing = !!(opts && opts.sequencing);
  const rows = gridParams().map(params => {
    const items = entries.map(e => ({
      day: e.signal.day, dir: e.signal.dir, ticker: e.signal.ticker,
      result: simulateSignal(e.signal, e.ticks, { ...params, slippage }),
    }));
    let results, skippedByRisk = 0;
    if (sequencing) {
      const seq = applySequencing(items);
      results = seq.taken; skippedByRisk = seq.skippedByRisk;
    } else {
      results = items.map(i => i.result);
    }
    const byTicker = {};
    for (const ticker of [...new Set(items.map(i => i.ticker))]) {
      byTicker[ticker] = summarize(items.filter(i => i.ticker === ticker).map(i => i.result));
    }
    return {
      params, label: paramLabel(params), current: isCurrent(params),
      summary: summarize(results), skippedByRisk, byTicker,
    };
  });
  rows.sort((a, b) => b.summary.totalPnl - a.summary.totalPnl);
  return rows;
}


/*
 * Entry-price variants (Sai, Dec 20 2026): shadow-test mid-price
 * entries. Live entries unchanged (limit ask+$0.03).
 * Fill model (conservative): a resting limit fills at the limit price
 * when a recorded ASK tick <= limit within the TTL. Ticks without a
 * recorded ask use ask ~= bid + signal spread (flagged estimated).
 * Chase variants enter at recorded ask + $0.03 on the first tick at/
 * after TTL expiry. Missed trades count $0 in variant P&L.
 */
const ENTRY_VARIANTS = [
  { id: 'ask+0.03', label: 'ask+$0.03 immediate (current live)', kind: 'immediate' },
  { id: 'mid-20s-chase', label: 'mid limit 20s TTL, then chase ask+$0.03', kind: 'limit', limitOf: (s) => (s.signalBid + s.signalAsk) / 2, ttlMs: 20000, chase: true },
  { id: 'mid-30s-chase', label: 'mid limit 30s TTL, then chase ask+$0.03', kind: 'limit', limitOf: (s) => (s.signalBid + s.signalAsk) / 2, ttlMs: 30000, chase: true },
  { id: 'bid+0.05-30s-chase', label: 'bid+$0.05 limit 30s TTL, then chase ask+$0.03', kind: 'limit', limitOf: (s) => s.signalBid + 0.05, ttlMs: 30000, chase: true },
  { id: 'mid-only-30s', label: 'mid limit 30s TTL, no chase (miss = no trade)', kind: 'limit', limitOf: (s) => (s.signalBid + s.signalAsk) / 2, ttlMs: 30000, chase: false },
];

function tickAsk(signal, tick) {
  if (tick.ask > 0) return { ask: tick.ask, estimated: false };
  const spread = Math.max(0.01, (signal.signalAsk || 0) - (signal.signalBid || 0));
  return { ask: round2(tick.bid + spread), estimated: true };
}

/*
 * Resolve a variant's entry on one signal path.
 * Returns {filled, entryPrice, entryTime, filledBy:'immediate'|'limit'|'chase'|null,
 *          estimatedAsk:bool} — filled=false is a miss (no trade).
 */
function resolveEntry(signal, ticks, variant) {
  const sigMs = typeof signal.signalTime === 'number'
    ? signal.signalTime : new Date(signal.signalTime).getTime();
  const usable = (ticks || []).filter(t => t.t >= sigMs && t.bid > 0);
  if (variant.kind === 'immediate') {
    return { filled: true, entryPrice: round2(signal.signalAsk + 0.03), entryTime: sigMs, filledBy: 'immediate', estimatedAsk: false };
  }
  const limit = round2(variant.limitOf(signal) * 100) / 100;
  const deadline = sigMs + variant.ttlMs;
  let estimatedAsk = false;
  for (const tick of usable) {
    if (tick.t > deadline) break;
    const a = tickAsk(signal, tick);
    if (a.estimated) estimatedAsk = true;
    if (a.ask <= limit + 1e-9) {
      return { filled: true, entryPrice: limit, entryTime: tick.t, filledBy: 'limit', estimatedAsk };
    }
  }
  if (!variant.chase) return { filled: false, entryPrice: null, entryTime: null, filledBy: null, estimatedAsk };
  const chaseTick = usable.find(t => t.t >= deadline);
  if (!chaseTick) return { filled: false, entryPrice: null, entryTime: null, filledBy: null, estimatedAsk };
  const a = tickAsk(signal, chaseTick);
  return {
    filled: true, entryPrice: round2(a.ask + 0.03), entryTime: chaseTick.t,
    filledBy: 'chase', estimatedAsk: estimatedAsk || a.estimated,
  };
}

/*
 * Per-variant report over entries [{signal,ticks}]: fill/miss rates,
 * avg entry improvement vs ask+$0.03 (filled only, $/share), and P&L
 * under current exit params and best grid params (missed = $0).
 */
function entryVariantReport(entries, bestParams) {
  const withData = entries.filter(e => e.ticks && e.ticks.length);
  return ENTRY_VARIANTS.map(variant => {
    const resolved = withData.map(e => ({ e, entry: resolveEntry(e.signal, e.ticks, variant) }));
    const filled = resolved.filter(r => r.entry.filled);
    const simWith = (params) => resolved.map(r => {
      if (!r.entry.filled) return { pnl: 0 };
      return simulateSignal(r.e.signal, r.e.ticks, {
        ...params, entryPrice: r.entry.entryPrice, entryTime: r.entry.entryTime,
      }) || { pnl: 0 };
    });
    const improvement = filled.length
      ? round2(filled.reduce((a, r) => a + ((r.e.signal.signalAsk + 0.03) - r.entry.entryPrice), 0) / filled.length * 100) / 100
      : null;
    return {
      id: variant.id, label: variant.label,
      signals: withData.length,
      filled: filled.length,
      limitFills: filled.filter(r => r.entry.filledBy === 'limit').length,
      chaseFills: filled.filter(r => r.entry.filledBy === 'chase').length,
      misses: withData.length - filled.length,
      fillRatePct: withData.length ? Math.round(1000 * filled.length / withData.length) / 10 : null,
      missRatePct: withData.length ? Math.round(1000 * (withData.length - filled.length) / withData.length) / 10 : null,
      avgImprovementPerShare: improvement,
      estimatedAskSignals: resolved.filter(r => r.entry.estimatedAsk).length,
      currentExits: summarize(simWith(CURRENT)),
      bestExits: bestParams ? summarize(simWith(bestParams)) : null,
    };
  });
}


/*
 * 2-contract scale-out shadow variant (Sai, Dec 20 2026). Live stays
 * 1 contract. Contract 1: hard TP at +tpPct. Contract 2 (runner):
 * trailing arm/giveback as params. Both share the same stop: a stop
 * tick before either leg exits closes BOTH at that bid. After the TP
 * leg banks, the runner keeps stop + trail protection. Force-exit
 * 15:50 ET closes whatever remains. Entry ask+slippage, both legs.
 * Returns {pnl (2-contract total $), pnlPerContract, premiumCommitted,
 * leg1:{reason,exitPrice,pnl}, leg2:{...}, peakBid} or null.
 */
function simulateScaleOut(signal, ticks, params) {
  const p = { ...CURRENT, slippage: 0.03, tpPct: 0.60, ...(params || {}) };
  const entry = p.entryPrice != null ? p.entryPrice : signal.signalAsk + p.slippage;
  if (!(entry > 0) || !ticks || !ticks.length) return null;
  const sigMs = p.entryTime != null ? p.entryTime
    : (typeof signal.signalTime === 'number'
      ? signal.signalTime : new Date(signal.signalTime).getTime());
  let leg1 = null, leg2 = null, peakBid = null, armed = false, last = null;
  const forceMins = forceExitMinutesFor(signal.day, FORCE_EXIT_MINUTES);
  const close = (tick, reason) => ({
    reason, exitPrice: tick.bid, exitTime: tick.t,
    pnl: round2((tick.bid - entry) * 100),
  });
  for (const tick of ticks) {
    if (tick.t < sigMs || !(tick.bid > 0)) continue;
    last = tick;
    const mins = tick.etMinutes != null ? tick.etMinutes : etMinutes(new Date(tick.t));
    if (mins >= forceMins) {
      if (!leg1) leg1 = close(tick, 'force-exit');
      if (!leg2) leg2 = close(tick, 'force-exit');
      break;
    }
    if (tick.bid <= entry * (1 - p.stopPct) + 1e-9) {
      if (!leg1) leg1 = close(tick, 'stop');
      if (!leg2) leg2 = close(tick, 'stop');
      break;
    }
    if (!leg1 && tick.bid >= entry * (1 + p.tpPct) - 1e-9) leg1 = close(tick, 'hard-tp');
    if (!leg2) {
      if (!armed && tick.bid >= entry * (1 + p.armPct) - 1e-9) armed = true;
      if (armed) {
        peakBid = peakBid == null ? tick.bid : Math.max(peakBid, tick.bid);
        if (tick.bid <= peakBid - trailGiveback(entry, peakBid, p.givebackPp, p.gainPct) + 1e-9) leg2 = close(tick, 'trail');
      }
    }
    if (leg1 && leg2) break;
  }
  if (!last) return null;
  if (!leg1) leg1 = close(last, 'end-of-data');
  if (!leg2) leg2 = close(last, 'end-of-data');
  const pnl = round2(leg1.pnl + leg2.pnl);
  return {
    pnl, pnlPerContract: round2(pnl / 2),
    premiumCommitted: round2(entry * 200),
    entryPrice: round2(entry), leg1, leg2, peakBid,
  };
}

const SCALEOUT_TP_PCTS = [0.40, 0.50, 0.60, 0.80];

/*
 * Scale-out report: (a) 1ct trailing current, (b) 2ct scale-out at
 * each TP level with current runner params, (c) 1ct hard-TP +60 only,
 * (d) 2ct scale-out +60 with best trailing grid params as runner.
 * bestParams: best trailing (hardTpPct null) grid row params or null.
 * Each row: summary (per-idea $), perContract summary (normalized),
 * avg/max premium committed, leg outcome counts for scale-out rows.
 */
function scaleOutReport(entries, bestParams, opts) {
  const slippage = opts && opts.slippage != null ? opts.slippage : 0.03;
  const withData = entries.filter(e => e.ticks && e.ticks.length);
  const mkRow = (id, label, contracts, simFn) => {
    const results = withData.map(e => simFn(e));
    const premiums = results.filter(Boolean).map(r => r.premiumCommitted);
    const row = {
      id, label, contracts,
      summary: summarize(results),
      perContract: summarize(results.map(r => r && { pnl: round2(r.pnl / contracts) })),
      avgPremiumCommitted: premiums.length ? round2(premiums.reduce((a, x) => a + x, 0) / premiums.length) : null,
      maxPremiumCommitted: premiums.length ? Math.max(...premiums) : null,
    };
    if (contracts === 2) {
      row.leg1Reasons = {}; row.leg2Reasons = {};
      for (const r of results.filter(Boolean)) {
        row.leg1Reasons[r.leg1.reason] = (row.leg1Reasons[r.leg1.reason] || 0) + 1;
        row.leg2Reasons[r.leg2.reason] = (row.leg2Reasons[r.leg2.reason] || 0) + 1;
      }
    }
    return row;
  };
  const oneCt = (params) => (e) => {
    const r = simulateSignal(e.signal, e.ticks, { ...params, slippage });
    return r && { ...r, premiumCommitted: round2((e.signal.signalAsk + slippage) * 100) };
  };
  const rows = [
    mkRow('1ct-trailing-current', '1ct trailing current (live)', 1, oneCt(CURRENT)),
    ...SCALEOUT_TP_PCTS.map(tpPct => mkRow(
      `2ct-scaleout-tp${Math.round(tpPct * 100)}`,
      `2ct scale-out TP+${Math.round(tpPct * 100)}% / trail runner${tpPct === 0.60 ? ' (proposed)' : ''}`,
      2, (e) => simulateScaleOut(e.signal, e.ticks, { ...CURRENT, tpPct, slippage }))),
    mkRow('1ct-hardtp60', '1ct hard-TP +60% only', 1,
      oneCt({ ...CURRENT, hardTpPct: 0.60 })),
  ];
  if (bestParams) {
    rows.push(mkRow('2ct-scaleout-tp60-best-runner',
      `2ct scale-out TP+60% / best runner (${paramLabel(bestParams)})`, 2,
      (e) => simulateScaleOut(e.signal, e.ticks, { ...bestParams, tpPct: 0.60, slippage })));
  }
  return rows;
}

function formatScaleOut(rows) {
  if (!rows || !rows.length) return '';
  const lines = ['', 'Scale-out shadow test (live stays 1 contract). Entry ask+$0.03 both legs; shared stop closes both; runner keeps stop+trail after TP banks; force-exit 15:50 ET. P&L per idea, per-contract normalized in parentheses.'];
  lines.push('variant                                  trades  win%   total$ (per-ct)     avgWin  avgLoss  maxDD$  avgPremium');
  for (const r of rows) {
    const s = r.summary;
    lines.push(`${r.label.padEnd(40)} ${String(s.trades).padEnd(7)} ${String(s.winPct != null ? s.winPct : '—').padEnd(6)} ${String('$' + s.totalPnl + ' ($' + r.perContract.totalPnl + ')').padEnd(19)} ${String(s.avgWin != null ? s.avgWin : '—').padEnd(7)} ${String(s.avgLoss != null ? s.avgLoss : '—').padEnd(8)} ${String(s.maxDrawdown).padEnd(7)} $${r.avgPremiumCommitted != null ? r.avgPremiumCommitted : '—'}${r.leg1Reasons ? `  legs TP/stop/force: ${r.leg1Reasons['hard-tp'] || 0}/${r.leg1Reasons.stop || 0}/${r.leg1Reasons['force-exit'] || 0} runner trail/stop/force: ${r.leg2Reasons.trail || 0}/${r.leg2Reasons.stop || 0}/${r.leg2Reasons['force-exit'] || 0}` : ''}`);
  }
  return lines.join('\n');
}


/*
 * Profitability filter shadow tests (Dec 20, 2026, Sai-approved).
 * All simulated under CURRENT exit rules on recorded paths; nothing
 * here gates live trading. Baseline = unfiltered current rules.
 */
function signalSpreadPct(signal) {
  if (signal.spreadPctAsk != null) return signal.spreadPctAsk;
  if (signal.signalAsk > 0 && signal.signalBid != null) {
    return (signal.signalAsk - signal.signalBid) / signal.signalAsk;
  }
  return null;
}
const SPREAD_THRESHOLDS = [0.05, 0.10, 0.15, 0.20, 0.25];
const TIME_BUCKETS = [
  { id: '09:30-10:00', from: 570, to: 600 },
  { id: '10:00-11:00', from: 600, to: 660 },
  { id: '11:00-12:00', from: 660, to: 720 },
  { id: '12:00-13:30', from: 720, to: 810 },
  { id: '13:30-14:30', from: 810, to: 870 },
  { id: '14:30-15:50', from: 870, to: 950 },
];
function timeBucket(signal) {
  const ms = typeof signal.signalTime === 'number'
    ? signal.signalTime : new Date(signal.signalTime).getTime();
  const mins = etMinutes(new Date(ms));
  const b = TIME_BUCKETS.find(x => mins >= x.from && mins < x.to);
  return b ? b.id : 'outside';
}
// Per-entry current-rules results with filter metadata attached.
function currentItems(entries, opts) {
  const slippage = opts && opts.slippage != null ? opts.slippage : 0.03;
  return entries.map(e => ({
    signal: e.signal,
    day: e.signal.day, dir: e.signal.dir, ticker: e.signal.ticker,
    result: simulateSignal(e.signal, e.ticks, { ...CURRENT, slippage }),
    spreadPct: signalSpreadPct(e.signal),
    bucket: timeBucket(e.signal),
    gamma: e.signal.gamma || null,
    session: e.signal.session || null,
  })).filter(i => i.result);
}
function spreadReport(items) {
  const rows = [{ threshold: null, label: 'unfiltered (CURRENT live)', summary: summarize(items.map(i => i.result)), removed: 0, removedPnl: 0 }];
  for (const th of SPREAD_THRESHOLDS) {
    const kept = items.filter(i => i.spreadPct == null || i.spreadPct <= th);
    const removed = items.filter(i => i.spreadPct != null && i.spreadPct > th);
    rows.push({
      threshold: th, label: `skip spread >${Math.round(th * 100)}% of ask`,
      summary: summarize(kept.map(i => i.result)),
      removed: removed.length,
      removedPnl: round2(removed.reduce((a, i) => a + i.result.pnl, 0)),
    });
  }
  return rows;
}
function timeReport(items) {
  const buckets = TIME_BUCKETS.map(b => {
    const inB = items.filter(i => i.bucket === b.id);
    const outB = items.filter(i => i.bucket !== b.id);
    return {
      bucket: b.id,
      summary: summarize(inB.map(i => i.result)),
      skipBucketSummary: summarize(outB.map(i => i.result)),
    };
  });
  return { buckets, baseline: summarize(items.map(i => i.result)) };
}
function tickerDirReport(items) {
  const keys = [...new Set(items.map(i => `${i.ticker}|${i.dir}`))].sort();
  const buckets = keys.map(k => {
    const [ticker, dir] = k.split('|');
    const inB = items.filter(i => i.ticker === ticker && i.dir === dir);
    const premium = inB.reduce((a, i) => a + (i.signal.signalAsk + 0.03) * 100, 0);
    const s = summarize(inB.map(i => i.result));
    return {
      ticker, dir, summary: s,
      capturePerPremiumPct: premium > 0 ? Math.round(1000 * s.totalPnl / premium) / 10 : null,
    };
  });
  const ranked = [...buckets].filter(b => b.summary.trades >= 3)
    .sort((a, b) => (a.summary.totalPnl / a.summary.trades) - (b.summary.totalPnl / b.summary.trades));
  const weakest = ranked[0] || null;
  const strongest = ranked[ranked.length - 1] || null;
  const isB = (i, b) => b && i.ticker === b.ticker && i.dir === b.dir;
  return {
    buckets, baseline: summarize(items.map(i => i.result)),
    weakest: weakest && { ticker: weakest.ticker, dir: weakest.dir },
    strongest: strongest && { ticker: strongest.ticker, dir: strongest.dir },
    skipWeakest: weakest
      ? summarize(items.filter(i => !isB(i, weakest)).map(i => i.result)) : null,
    doubleStrongest: strongest ? summarize(items.flatMap(i =>
      isB(i, strongest) ? [i.result, { pnl: i.result.pnl }] : [i.result])) : null,
    doubleStrongestNormalized: strongest ? (() => {
      const s = summarize(items.flatMap(i =>
        isB(i, strongest) ? [i.result, { pnl: i.result.pnl }] : [i.result]));
      const contracts = items.length + items.filter(i => isB(i, strongest)).length;
      return { ...s, pnlPerContract: contracts ? round2(s.totalPnl / contracts) : null, contracts };
    })() : null,
  };
}
function gammaReport(items) {
  const withG = items.filter(i => i.gamma && !i.gamma.error);
  const grp = (label, pred) => ({
    label, summary: summarize(withG.filter(pred).map(i => i.result)),
  });
  return {
    withGamma: withG.length, withoutGamma: items.length - withG.length,
    baseline: summarize(withG.map(i => i.result)),
    groups: [
      grp('wall room (not into wall)', i => i.gamma.intoWall === false),
      grp('into wall (<=0.3% room)', i => i.gamma.intoWall === true),
      grp('flip-aligned', i => i.gamma.flipAligned === true),
      grp('flip-against', i => i.gamma.flipAligned === false),
      grp('positive gamma', i => i.gamma.gammaSign === 'positive'),
      grp('negative gamma', i => i.gamma.gammaSign === 'negative'),
    ],
    skipIntoWall: summarize(withG.filter(i => i.gamma.intoWall !== true).map(i => i.result)),
  };
}
/*
 * Session-context shadow tags (Dec 22, 2026): Asia range wide vs
 * trailing median + signal direction agreeing with London net
 * direction. Backtest-suggested, unproven on SAM signals; report
 * only, never gates live.
 */
function sessionReport(items) {
  const withS = items.filter(i => i.session && !i.session.error
    && i.session.sessionBucket != null);
  const grp = (label, pred) => ({
    label, summary: summarize(withS.filter(pred).map(i => i.result)),
  });
  return {
    withSession: withS.length, withoutSession: items.length - withS.length,
    baseline: summarize(withS.map(i => i.result)),
    groups: [
      grp('both (asia-wide + london-agree)', i => i.session.sessionBucket === 'both'),
      grp('asia-wide only', i => i.session.sessionBucket === 'asia-wide-only'),
      grp('london-agree only', i => i.session.sessionBucket === 'london-agree-only'),
      grp('neither', i => i.session.sessionBucket === 'neither'),
      grp('asia-wide (any london)', i => i.session.asiaWide === true),
      grp('asia-narrow (any london)', i => i.session.asiaWide === false),
      grp('london-agree (any asia)', i => i.session.londonAgree === true),
      grp('london-disagree (any asia)', i => i.session.londonAgree === false),
    ],
    onlyBoth: summarize(withS.filter(i => i.session.sessionBucket === 'both').map(i => i.result)),
  };
}
/*
 * Daily sequencing variants: two-losses rule (current live) vs hard
 * daily loss limit vs both vs neither. Day P&L settles at exit time;
 * no new entries once closed day P&L <= -limit. Open positions exit
 * normally (their P&L counts when they close).
 */
function applyDailyRules(items, opts) {
  const o = opts || {};
  const byDay = new Map();
  const taken = [];
  let skipped = 0;
  const breachDays = new Set();
  for (const item of items) {
    if (!byDay.has(item.day)) {
      byDay.set(item.day, { losses: 0, dirLosses: {}, closedPnl: 0, pending: [] });
    }
    const st = byDay.get(item.day);
    const sigMs = typeof item.signal.signalTime === 'number'
      ? item.signal.signalTime : new Date(item.signal.signalTime).getTime();
    st.pending = st.pending.filter(p => {
      if (p.exitTime <= sigMs) { st.closedPnl = round2(st.closedPnl + p.pnl); return false; }
      return true;
    });
    const limitHit = o.limit != null && st.closedPnl <= -o.limit;
    if (limitHit) breachDays.add(item.day);
    const twoLossHit = o.twoLosses
      && (st.losses >= 2 || (st.dirLosses[item.dir] || 0) >= 2);
    if (limitHit || twoLossHit) { skipped++; continue; }
    taken.push(item.result);
    st.pending.push({ exitTime: item.result.exitTime, pnl: item.result.pnl });
    if (item.result.pnl < 0) {
      st.losses++;
      st.dirLosses[item.dir] = (st.dirLosses[item.dir] || 0) + 1;
    }
  }
  return { taken, skipped, breachDays: [...breachDays] };
}
const DAILY_LIMITS = [200, 300, 400, 500];
function dailyLossReport(items) {
  const mk = (id, label, opts) => {
    const r = applyDailyRules(items, opts);
    return {
      id, label, summary: summarize(r.taken),
      skipped: r.skipped, breachDays: r.breachDays,
      daysAffected: r.breachDays.length,
    };
  };
  const rows = [
    mk('neither', 'no daily rule', {}),
    mk('two-losses', 'two-losses (CURRENT live)', { twoLosses: true }),
    ...DAILY_LIMITS.map(limit => mk(`limit-${limit}`, `daily loss limit -$${limit} only`, { limit })),
    ...DAILY_LIMITS.map(limit => mk(`both-${limit}`, `two-losses + daily limit -$${limit}`, { twoLosses: true, limit })),
  ];
  const cur = rows.find(r => r.id === 'two-losses');
  for (const r of rows) r.deltaVsCurrent = round2(r.summary.totalPnl - cur.summary.totalPnl);
  return rows;
}
function filterReports(entries, opts) {
  const items = currentItems(entries, opts);
  return {
    items: items.length,
    spread: spreadReport(items),
    time: timeReport(items),
    tickerDir: tickerDirReport(items),
    gamma: gammaReport(items),
    session: sessionReport(items),
    dailyLoss: dailyLossReport(items),
  };
}
function fmtSummary(s) {
  return `${s.trades} trades win ${s.winPct != null ? s.winPct + '%' : '—'} total $${s.totalPnl} avgWin ${s.avgWin != null ? '$' + s.avgWin : '—'} avgLoss ${s.avgLoss != null ? '$' + s.avgLoss : '—'} maxDD $${s.maxDrawdown}`;
}
function formatFilters(f, totalEntries) {
  if (!f) return '';
  const lines = ['', 'Profitability filter shadow tests (live rules unchanged; simulated under CURRENT exits).'];
  if (totalEntries < 30) lines.push('WARNING: small sample (<30) — filter deltas are noise-prone; do not enable live on this alone.');
  lines.push('Spread filter (skip if (ask-bid)/ask above threshold):');
  for (const r of f.spread) {
    lines.push(`  ${r.label.padEnd(28)} ${fmtSummary(r.summary)}${r.threshold != null ? `  removed ${r.removed} trades (their P&L $${r.removedPnl})` : ''}`);
  }
  lines.push('Time-of-day buckets (ET):');
  for (const b of f.time.buckets) {
    lines.push(`  ${b.bucket.padEnd(28)} ${fmtSummary(b.summary)}  | skipping bucket -> $${b.skipBucketSummary.totalPnl}`);
  }
  lines.push('Ticker x direction:');
  for (const b of f.tickerDir.buckets) {
    lines.push(`  ${(b.ticker + ' ' + b.dir).padEnd(28)} ${fmtSummary(b.summary)}  capture/premium ${b.capturePerPremiumPct != null ? b.capturePerPremiumPct + '%' : '—'}`);
  }
  if (f.tickerDir.weakest) {
    lines.push(`  skip weakest (${f.tickerDir.weakest.ticker} ${f.tickerDir.weakest.dir}) -> ${fmtSummary(f.tickerDir.skipWeakest)}`);
    lines.push(`  2x strongest (${f.tickerDir.strongest.ticker} ${f.tickerDir.strongest.dir}) -> ${fmtSummary(f.tickerDir.doubleStrongest)} (per-contract $${f.tickerDir.doubleStrongestNormalized.pnlPerContract})`);
  }
  lines.push(`Gamma regime (0DTE ZeroGEX at signal; ${f.gamma.withGamma} with data, ${f.gamma.withoutGamma} without):`);
  for (const g of f.gamma.groups) lines.push(`  ${g.label.padEnd(28)} ${fmtSummary(g.summary)}`);
  lines.push(`  ${'skip into-wall'.padEnd(28)} ${fmtSummary(f.gamma.skipIntoWall)}`);
  if (f.session) {
    lines.push(`Session context (asia-wide + london-agree tags; ${f.session.withSession} with data, ${f.session.withoutSession} without):`);
    for (const g of f.session.groups) lines.push(`  ${g.label.padEnd(34)} ${fmtSummary(g.summary)}`);
  }
  lines.push('Daily loss limit sequencing:');
  for (const r of f.dailyLoss) {
    lines.push(`  ${r.label.padEnd(34)} ${fmtSummary(r.summary)}  skipped ${r.skipped}  breach-days ${r.daysAffected}  delta vs current $${r.deltaVsCurrent}`);
  }
  return lines.join('\n');
}


/*
 * Underlying-level exit shadow test (Dec 23, 2026, Sai-approved).
 * Live exits trigger only on the option bid; these variants ask what
 * would have happened if the position ALSO exited when the underlying
 * invalidated: (a) spot-stop: 1m close adverse by X bp from the
 * pre-signal spot, (b) VWAP break: 1m close crossing session VWAP
 * against the trade direction (only when entry was on the right side
 * of VWAP). Exit price = first recorded option bid tick at/after the
 * trigger bar close; if current exits fire first, result is unchanged.
 * Also compared, offline only: 9/21 EMA cross, RSI through 50, and
 * support/resistance (underlying-research.js).
 * Underlying 1m bars: Yahoo, fetched nightly and cached in the data
 * dir as underlying-YYYY-MM-DD-TICKER.json (Yahoo 1m retention is
 * only ~7 days, so the cache is what makes history accumulate).
 * Report only; never gates live.
 */
const UNDERLYING_VARIANTS = [
  { id: 'spot-stop-10bp', kind: 'spot', bp: 10 },
  { id: 'spot-stop-15bp', kind: 'spot', bp: 15 },
  { id: 'spot-stop-20bp', kind: 'spot', bp: 20 },
  { id: 'spot-stop-30bp', kind: 'spot', bp: 30 },
  { id: 'vwap-break', kind: 'vwap' },
  ...RESEARCH_VARIANTS, // offline only: EMA, RSI, support/resistance
];
function underlyingTrigger(signal, bars, variant, prior) {
  if (variant.kind !== 'spot' && variant.kind !== 'vwap') return researchTrigger(signal, bars, prior, variant);
  const bs = sessionBars(bars);
  const entryIdx = entryIndex(bs, toMs(signal.signalTime));
  if (entryIdx < 0) return null;
  const entrySpot = bs[entryIdx].c;
  const bullish = isBullish(signal);
  const vwap = variant.kind === 'vwap' ? vwapSeries(bs) : null;
  if (vwap) {
    if (vwap[entryIdx] == null) return null;
    if (wrongSide(entrySpot, vwap[entryIdx], bullish)) return { inapplicable: true, entrySpot };
  }
  const stopLevel = variant.kind === 'spot' ? spotStopLevel(entrySpot, bullish, variant.bp) : null;
  for (let i = entryIdx + 1; i < bs.length; i++) {
    const hit = vwap ? vwap[i] != null && wrongSide(bs[i].c, vwap[i], bullish)
      : beyond(bs[i].c, stopLevel, bullish);
    if (hit) return { triggerTime: bs[i].t + BAR_MS, entrySpot, triggerSpot: bs[i].c };
  }
  return { entrySpot };
}
function simulateUnderlyingExit(signal, ticks, bars, variant, opts, prior) {
  const slippage = opts && opts.slippage != null ? opts.slippage : 0.03;
  const baseline = simulateSignal(signal, ticks, { ...CURRENT, slippage });
  if (!baseline) return null;
  const trig = underlyingTrigger(signal, bars, variant, prior);
  if (!trig || trig.inapplicable || trig.triggerTime == null
      || trig.triggerTime >= baseline.exitTime) {
    return { ...baseline, underlyingTriggered: false, inapplicable: !!(trig && trig.inapplicable) };
  }
  const exitTick = (ticks || []).find(t => t.t >= trig.triggerTime && t.bid > 0);
  if (!exitTick) return { ...baseline, underlyingTriggered: false };
  const entry = signal.signalAsk + slippage;
  return {
    exitPrice: exitTick.bid, exitTime: exitTick.t, reason: variant.id,
    pnl: round2((exitTick.bid - entry) * 100), peakBid: baseline.peakBid,
    underlyingTriggered: true,
  };
}
function underlyingReport(entries, underlyingByKey, opts) {
  const withBars = entries.filter(e => {
    const bars = underlyingByKey && underlyingByKey.get(`${e.signal.day}|${e.signal.ticker}`);
    return bars && bars.length;
  });
  const baseline = summarize(withBars.map(e =>
    simulateSignal(e.signal, e.ticks, { ...CURRENT, slippage: opts && opts.slippage != null ? opts.slippage : 0.03 })));
  const rows = UNDERLYING_VARIANTS.map(variant => {
    const results = withBars.map(e => simulateUnderlyingExit(
      e.signal, e.ticks, underlyingByKey.get(`${e.signal.day}|${e.signal.ticker}`), variant, opts,
      underlyingByKey.get(`${e.signal.day}|${e.signal.ticker}|prior`)));
    const summary = summarize(results);
    return {
      id: variant.id, summary,
      triggered: results.filter(r => r && r.underlyingTriggered).length,
      inapplicable: results.filter(r => r && r.inapplicable).length,
      deltaVsBaseline: round2(summary.totalPnl - baseline.totalPnl),
    };
  });
  return { withBars: withBars.length, withoutBars: entries.length - withBars.length, baseline, rows };
}
function formatUnderlying(rep) {
  if (!rep) return '';
  const lines = ['', `Underlying-level exit shadow test (live exits unchanged; ${rep.withBars} entries with underlying bars, ${rep.withoutBars} without):`];
  lines.push(`  ${'current exits (baseline)'.padEnd(34)} ${fmtSummary(rep.baseline)}`);
  for (const r of rep.rows) {
    lines.push(`  ${r.id.padEnd(34)} ${fmtSummary(r.summary)}  triggered ${r.triggered}${r.inapplicable ? ` inapplicable ${r.inapplicable}` : ''}  delta vs baseline $${r.deltaVsBaseline}`);
  }
  lines.push(`  ${rep.rows.length} rules compared on ${rep.withBars} trades: with this many, one will look good by chance.${rep.withBars < 30 ? ' WARNING: small sample (<30) — do not turn any on from this.' : ''} "inapplicable" = no data, or already against the trade at entry.`);
  return lines.join('\n');
}
// Fetch + cache Yahoo 1m underlying bars for needed ticker/days.
// Best-effort: failures leave coverage gaps, never throw.
function fetchYahoo1m(ticker) {
  const symbol = ticker === 'SPX' ? '%5EGSPC' : encodeURIComponent(ticker);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=7d&interval=1m&includePrePost=false`;
  return new Promise((resolve) => {
    let req;
    try {
      req = https.get(url, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }, (res) => {
        let body = '';
        res.on('data', c => { body += c; if (body.length > 8e6) req.destroy(); });
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            const result = JSON.parse(body).chart.result[0];
            const q = result.indicators.quote[0];
            const bars = [];
            result.timestamp.forEach((ts, i) => {
              const [o, h, l, c, v] = [q.open[i], q.high[i], q.low[i], q.close[i], q.volume[i]];
              if ([o, h, l, c].every(x => typeof x === 'number' && isFinite(x))) {
                bars.push({ t: ts * 1000, o, h, l, c, v: v || 0 });
              }
            });
            resolve(bars);
          } catch (_) { resolve(null); }
        });
      });
    } catch (_) { return resolve(null); }
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
const etDayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
});
async function ensureUnderlying(dataDir, entries, existing) {
  const byKey = existing || new Map();
  const today = etDayFmt.format(new Date());
  const needed = new Map(); // ticker -> Set(days missing or today)
  for (const e of entries) {
    const k = `${e.signal.day}|${e.signal.ticker}`;
    // Days cached before previous-session bars were kept are fetched again
    // while Yahoo still has them.
    if (!byKey.has(k) || !byKey.has(`${k}|prior`) || e.signal.day === today) {
      if (!needed.has(e.signal.ticker)) needed.set(e.signal.ticker, new Set());
      needed.get(e.signal.ticker).add(e.signal.day);
    }
  }
  for (const [ticker, days] of needed) {
    const bars = await fetchYahoo1m(ticker);
    if (!bars) continue;
    const byDay = new Map();
    for (const b of bars) {
      const d = etDayFmt.format(new Date(b.t));
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(b);
    }
    for (const day of days) {
      const dayBars = byDay.get(day) || [];
      const priorDay = [...byDay.keys()].filter(d => d < day).sort().pop();
      const prior = priorDay ? byDay.get(priorDay) : null;
      if (!dayBars.length) continue;
      byKey.set(`${day}|${ticker}`, dayBars);
      if (prior) byKey.set(`${day}|${ticker}|prior`, prior);
      try {
        fs.writeFileSync(path.join(dataDir, `underlying-${day}-${ticker}.json`),
          JSON.stringify({ ticker, day, fetchedAt: new Date().toISOString(), bars: dayBars, prior }));
      } catch (_) {}
    }
  }
  return byKey;
}

// --- data loading ---
function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch (_) { return null; } })
      .filter(Boolean);
  } catch (_) { return []; }
}

function loadData(dataDir, opts) {
  const allSignals = !!(opts && opts.allSignals);
  let files = [];
  try { files = fs.readdirSync(dataDir); } catch (_) {}
  const signals = [];
  const gammaByKey = new Map(); // `${occ}|${signalTime}` -> gamma row
  const sessionByKey = new Map(); // `${occ}|${signalTime}` -> session row
  const underlyingByKey = new Map(); // `${day}|${ticker}` -> 1m bars
  const ticksByKey = new Map(); // `${day}|${occ}` -> [{t,bid}]
  const pushTick = (day, occ, t, bid, ask) => {
    if (!(bid > 0) || !isFinite(t)) return;
    const k = `${day}|${occ}`;
    if (!ticksByKey.has(k)) ticksByKey.set(k, []);
    ticksByKey.get(k).push({ t, bid, ask: ask > 0 ? ask : null });
  };
  for (const f of files.sort()) {
    if (/^signals-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) signals.push(...readJsonl(path.join(dataDir, f)));
    else if (/^gamma-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) {
      for (const row of readJsonl(path.join(dataDir, f))) {
        gammaByKey.set(`${row.occ}|${row.signalTime}`, row);
      }
    }
    else if (/^session-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) {
      for (const row of readJsonl(path.join(dataDir, f))) {
        sessionByKey.set(`${row.occ}|${row.signalTime}`, row);
      }
    }
    else if (/^underlying-\d{4}-\d{2}-\d{2}-[A-Z]+\.json$/.test(f)) {
      try {
        const row = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8'));
        if (row && row.day && row.ticker && Array.isArray(row.bars)) {
          underlyingByKey.set(`${row.day}|${row.ticker}`, row.bars);
          if (Array.isArray(row.prior)) underlyingByKey.set(`${row.day}|${row.ticker}|prior`, row.prior);
        }
      } catch (_) {}
    }
    else if (/^bidpaths-(\d{4}-\d{2}-\d{2})\.jsonl$/.test(f)) {
      for (const row of readJsonl(path.join(dataDir, f))) {
        pushTick(row.day, row.occ, new Date(row.t).getTime(), row.bid, row.ask);
      }
    } else if (/^bars-(\d{4}-\d{2}-\d{2})\.jsonl$/.test(f)) {
      const day = f.slice(5, 15);
      for (const row of readJsonl(path.join(dataDir, f))) {
        if (Array.isArray(row.bars)) {
          for (const b of row.bars) pushTick(row.day || day, row.occ, new Date(b.t).getTime(), b.bid != null ? b.bid : b.close, b.ask);
        } else {
          pushTick(row.day || day, row.occ, new Date(row.t).getTime(), row.bid != null ? row.bid : row.close, row.ask);
        }
      }
    }
  }
  for (const arr of ticksByKey.values()) {
    arr.sort((a, b) => a.t - b.t);
    for (const tick of arr) tick.etMinutes = etMinutes(new Date(tick.t));
  }
  signals.sort((a, b) => new Date(a.signalTime) - new Date(b.signalTime));
  const seen = new Set();
  const entries = [];
  let duplicateSignals = 0;
  for (const signal of signals) {
    const k = `${signal.day}|${signal.occ}`;
    if (!allSignals && seen.has(k)) { duplicateSignals++; continue; }
    seen.add(k);
    signal.gamma = gammaByKey.get(`${signal.occ}|${signal.signalTime}`) || null;
    signal.session = sessionByKey.get(`${signal.occ}|${signal.signalTime}`) || null;
    entries.push({ signal, ticks: ticksByKey.get(k) || [] });
  }
  return { entries, totalSignals: signals.length, duplicateSignals, days: [...new Set(signals.map(s => s.day))], underlyingByKey };
}

function formatEntryVariants(variants) {
  if (!variants || !variants.length) return '';
  const lines = ['', 'Entry-price variants (shadow test; live stays ask+$0.03). Fill model: limit fills at limit when recorded ask <= limit within TTL; missing ask estimated as bid+signal spread; chase = recorded ask+$0.03 at/after TTL; miss = $0.'];
  lines.push('variant                          fill%  miss%  limit/chase  avgImprove$/sh  P&L current-exits  P&L best-exits');
  for (const v of variants) {
    lines.push(`${v.label.padEnd(32)} ${String(v.fillRatePct).padEnd(6)} ${String(v.missRatePct).padEnd(6)} ${String(v.limitFills + '/' + v.chaseFills).padEnd(12)} ${String(v.avgImprovementPerShare != null ? v.avgImprovementPerShare : '—').padEnd(15)} $${String(v.currentExits.totalPnl).padEnd(17)} ${v.bestExits ? '$' + v.bestExits.totalPnl : '—'}${v.estimatedAskSignals ? `  (ask estimated on ${v.estimatedAskSignals} signals)` : ''}`);
  }
  return lines.join('\n');
}

function formatReport(data, rows, opts) {
  const lines = [];
  const withData = data.entries.filter(e => e.ticks.length).length;
  lines.push(`Exit tuning — ${data.totalSignals} signals recorded (${data.days.length} day(s): ${data.days.join(', ') || 'none'}), ${data.entries.length} simulated entries (${data.duplicateSignals} duplicate-contract signals excluded), ${withData} with bid-path data`);
  if (data.entries.length < 10) {
    lines.push('Fewer than 10 signals recorded: counts only, no tuning claims yet.');
    return lines.join('\n');
  }
  if (data.entries.length < 30) lines.push('WARNING: small sample (<30) — rankings are noise-prone; do not change live params on this alone.');
  else if (data.entries.length < 80) lines.push('Note: modest sample (<80) — treat top rows as candidates, not conclusions.');
  lines.push(`Entry ask+${(opts.slippage != null ? opts.slippage : 0.03).toFixed(2)}, 1 contract, force-exit 15:50 ET (12:50 on early closes)${opts.sequencing ? ', risk sequencing ON' : ''}. P&L USD/contract.`);
  lines.push('');
  lines.push('rank  params                  trades  win%   total$  avgWin  avgLoss  maxDD$');
  rows.slice(0, 15).forEach((r, i) => {
    const s = r.summary;
    lines.push(`${String(i + 1).padEnd(5)} ${r.label.padEnd(23)} ${String(s.trades).padEnd(7)} ${String(s.winPct != null ? s.winPct : '—').padEnd(6)} ${String(s.totalPnl).padEnd(7)} ${String(s.avgWin != null ? s.avgWin : '—').padEnd(7)} ${String(s.avgLoss != null ? s.avgLoss : '—').padEnd(8)} ${s.maxDrawdown}${r.current ? '  <- CURRENT' : ''}`);
  });
  const cur = rows.find(r => r.current);
  if (cur && rows.indexOf(cur) >= 15) {
    const s = cur.summary;
    lines.push(`...   ${cur.label.padEnd(23)} ${String(s.trades).padEnd(7)} ${String(s.winPct).padEnd(6)} ${String(s.totalPnl).padEnd(7)} ${String(s.avgWin).padEnd(7)} ${String(s.avgLoss).padEnd(8)} ${s.maxDrawdown}  <- CURRENT (rank ${rows.indexOf(cur) + 1}/${rows.length})`);
  }
  for (const [name, row] of [['best', rows[0]], ['current', cur]]) {
    if (!row) continue;
    const parts = Object.entries(row.byTicker)
      .map(([t, s]) => `${t}: ${s.wins}/${s.trades} $${s.totalPnl}`).join(' · ');
    lines.push(`By ticker (${name} ${row.label}): ${parts}`);
  }
  return lines.join('\n');
}

async function main(argv) {
  const args = argv.slice(2);
  const opts = {
    json: args.includes('--json'),
    sequencing: args.includes('--sequencing'),
    allSignals: args.includes('--all-signals'),
    slippage: 0.03,
  };
  const slipIdx = args.indexOf('--slippage');
  if (slipIdx >= 0) opts.slippage = parseFloat(args[slipIdx + 1]) || 0;
  const dataDir = args.find(a => !a.startsWith('--') && a !== String(opts.slippage))
    || process.env.DATA_DIR || '/app/data';
  const data = loadData(dataDir, opts);
  const rows = data.entries.length >= 10 ? runGrid(data.entries, opts) : [];
  // Sensitivity: current params at ask+0.
  let sensitivity = null;
  if (rows.length) {
    const cur0 = runGrid(data.entries, { ...opts, slippage: 0 }).find(r => r.current);
    sensitivity = cur0 ? cur0.summary : null;
  }
  const variants = rows.length ? entryVariantReport(data.entries, rows[0].params) : [];
  const bestTrailing = rows.find(r => r.params.hardTpPct == null && !r.params.timeStopMin); // scale-out has no time stop
  const scaleOut = rows.length
    ? scaleOutReport(data.entries, bestTrailing ? bestTrailing.params : null, opts) : [];
  const filters = rows.length ? filterReports(data.entries, opts) : null;
  const underlyingByKey = rows.length
    ? await ensureUnderlying(dataDir, data.entries, data.underlyingByKey) : data.underlyingByKey;
  const underlying = rows.length ? underlyingReport(data.entries, underlyingByKey, opts) : null;
  if (opts.json) {
    console.log(JSON.stringify({
      dataDir, totalSignals: data.totalSignals, entries: data.entries.length,
      duplicateSignals: data.duplicateSignals, days: data.days,
      withData: data.entries.filter(e => e.ticks.length).length,
      sequencing: opts.sequencing, slippage: opts.slippage,
      currentAtAsk: sensitivity,
      entryVariants: variants,
      scaleOut,
      filters,
      underlying,
      rows: rows.map(r => ({ label: r.label, current: r.current, params: r.params, summary: r.summary, skippedByRisk: r.skippedByRisk, byTicker: r.byTicker })),
    }, null, 1));
  } else {
    console.log(formatReport(data, rows, opts));
    if (variants.length) console.log(formatEntryVariants(variants));
    if (scaleOut.length) console.log(formatScaleOut(scaleOut));
    if (filters) console.log(formatFilters(filters, data.entries.length));
    if (underlying) console.log(formatUnderlying(underlying));
    if (sensitivity) console.log(`Sensitivity: current params at ask+0.00 -> total $${sensitivity.totalPnl}, win ${sensitivity.winPct}% (${sensitivity.wins}/${sensitivity.trades})`);
  }
}

if (require.main === module) main(process.argv).catch(e => { console.error(e); process.exit(1); });

module.exports = { signalSpreadPct, spreadReport, timeBucket, timeReport, tickerDirReport, gammaReport, sessionReport, underlyingTrigger, simulateUnderlyingExit, underlyingReport, formatUnderlying, UNDERLYING_VARIANTS, applyDailyRules, dailyLossReport, currentItems, filterReports, formatFilters, SPREAD_THRESHOLDS, TIME_BUCKETS, DAILY_LIMITS, simulateSignal, simulateScaleOut, scaleOutReport, formatScaleOut, SCALEOUT_TP_PCTS, summarize, applySequencing, runGrid, gridParams, paramLabel, isCurrent, loadData, formatReport, formatEntryVariants, ENTRY_VARIANTS, resolveEntry, entryVariantReport, CURRENT, GRID, etMinutes };
