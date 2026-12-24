'use strict';
/*
 * Signal executor (Dec 18-19, 2026).
 *
 * Receives channel-monitor webhooks (SAM #0dte-etf-contracts-alerts),
 * parses 0DTE signals, applies Sai's risk rules, 1 contract per signal.
 *
 * Modes:
 *  - Shadow (LIVE_TRADING!=1, blank SIGNAL_AUTHOR_ALLOWLIST or KILL file): simulated entry at signal ask,
 *    exits from Yahoo 1m bars at -25% stop / +60% TP, force-exit 15:55 ET.
 *  - Live + ENTRY_ONLY=1: real SnapTrade entry; Sai exits manually;
 *    executor only confirms fill + detects manual exit to free the slot.
 *  - Live + ENTRY_ONLY=0 (authorized Dec 19, 2026): real entry AND real
 *    auto-exits. Exit triggers evaluate on IB Gateway OPRA bid ticks
 *    (read-only market data; orders still via SnapTrade):
 *      stop        bid <= fill * (1 - STOP_PCT)              [0.25]
 *      trail arm   bid >= fill * (1 + TRAIL_ARM_PCT)         [0.30]
 *      trail exit  bid <= peakBid - TRAIL_GIVEBACK_PCT*fill  [0.15]
 *                  (TRAIL_GIVEBACK_GAIN_PCT widens it for big winners; off)
 *      time stop   TIME_STOP_MINUTES after the fill, not in profit [off]
 *      force-exit  at/after FORCE_EXIT_ET                    [15:50]
 *                  (same distance before the bell on early closes: 12:50)
 *      underlying  the ETF's 1m close moves UNDERLYING_STOP_BP against the
 *                  entry, or crosses VWAP the wrong way (UNDERLYING_VWAP_EXIT=1).
 *                  Both off by default; they add to the rules above and never
 *                  replace them. Rules in underlying.js.
 *    No hard take-profit. Exit = SELL_TO_CLOSE MARKET order (Sai,
 *    Dec 20 2026; trailing-stop method). A resting unfilled market exit
 *    alerts and is never replaced with a second sell.
 *
 * Env:
 *  PORT, DATA_DIR, TICKERS, MAX_OPEN, POLL_SECONDS
 *  STOP_PCT, TP_PCT (shadow only), TRAIL_ARM_PCT, TRAIL_GIVEBACK_PCT,
 *  TRAIL_GIVEBACK_GAIN_PCT, FORCE_EXIT_ET, ENTRY_CUTOFF_MINUTES, EARLY_CLOSE_DATES,
 *  TIME_STOP_MINUTES, UNDERLYING_STOP_BP, UNDERLYING_VWAP_EXIT, IB_HOST, IB_PORT, IB_CLIENT_ID
 *  LIVE_TRADING, ENTRY_ONLY, LIVE_INCLUDE_PRE10, MAX_PREMIUM_USD,
 *  SIGNAL_AUTHOR_ALLOWLIST (required for live), SNAPTRADE_* (see live.js)
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const live = require('./live');
const { decideExit, trailGiveback, parseForceExitEt } = require('./exit-logic');
const { forceExitMinutesFor } = require('./market-hours');
const { decideUnderlyingExit, parseStopBp } = require('./underlying');
const { IBFeed, contractFor } = require('./ibfeed');
const { alert, urgent, ping, contractName, alertsEnabled } = require('./alerts');
const { HTML: DASHBOARD_HTML } = require('./dashboard');
const { BidPathRecorder } = require('./recorder');
const { logGamma } = require('./gamma');
const { logSession } = require('./session');
const { positionHeld, guardFillPrice, guardExitFillPrice, classifyOrderStatus, filledQty, signalSanity, spreadHitsStop, excludeClosedOrders, orderMatchesOcc, bootEntryDecision, exitUnknownDecision, createExitClaims, exitManageDecision, runConcurrent, isStaleSignal, createMutex, rememberId, parseAllowlist, authorAllowed, parseSignal, looksLikeSignal, MAX_SIGNAL_CONTENT, tailEventLines, fastPollDelay, isRateLimitError, parseEntryCutoffMinutes, entryCutoffEt, formatEt } = require('./guards');
const crypto = require('crypto');
const STARTED_AT = Date.now();
const killSwitchOn = () => fs.existsSync(path.join(DATA_DIR, 'KILL'));

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR || '/app/data';
// SPX is hard-blocked (Sai scope Dec 19-20, 2026) even if env lists it:
// a cheap far-OTM SPX 0DTE under the premium cap must not trade.
const TICKERS = (process.env.TICKERS || 'SPY').split(',').map(s => s.trim()).filter(t => t && t !== 'SPX');
const SIGNAL_SECRET = (process.env.SIGNAL_SECRET || '').trim();
// H2: only allowlisted Discord authors may place trades (SAM bot).
const AUTHOR_ALLOWLIST = parseAllowlist(process.env.SIGNAL_AUTHOR_ALLOWLIST);
const MAX_OPEN = parseInt(process.env.MAX_OPEN || '3', 10);
const STOP_PCT = parseFloat(process.env.STOP_PCT || '0.25');
const TP_PCT = parseFloat(process.env.TP_PCT || '0.60');
const POLL_SECONDS = parseInt(process.env.POLL_SECONDS || '20', 10);
const EXIT_CFG = {
  stopPct: STOP_PCT,
  trailArmPct: parseFloat(process.env.TRAIL_ARM_PCT || '0.30'),
  trailGivebackPct: parseFloat(process.env.TRAIL_GIVEBACK_PCT || '0.15'),
  trailGivebackGainPct: parseFloat(process.env.TRAIL_GIVEBACK_GAIN_PCT || '0') || 0,
  timeStopMinutes: Math.max(0, parseFloat(process.env.TIME_STOP_MINUTES || '0') || 0),
  forceExitMinutes: parseForceExitEt(process.env.FORCE_EXIT_ET || '15:50'),
  staleMs: 10000,
};
const UNDERLYING_STOP = parseStopBp(process.env.UNDERLYING_STOP_BP);
const UNDERLYING_CFG = { spotStopBp: UNDERLYING_STOP.bp, vwapExit: process.env.UNDERLYING_VWAP_EXIT === '1' };
const UNDERLYING_ON = !live.ENTRY_ONLY && (UNDERLYING_CFG.spotStopBp > 0 || UNDERLYING_CFG.vwapExit);
const underlyingRules = () => [
  UNDERLYING_CFG.spotStopBp > 0 && `ETF moves ${UNDERLYING_CFG.spotStopBp / 100}% against entry`,
  UNDERLYING_CFG.vwapExit && 'ETF breaks VWAP',
].filter(Boolean).join(' or ');
const extraRules = () => [
  UNDERLYING_ON && underlyingRules(),
  EXIT_CFG.timeStopMinutes > 0 && `not in profit after ${EXIT_CFG.timeStopMinutes}m`,
].filter(Boolean).join(' or ');
const ENTRY_CUTOFF_MINUTES = parseEntryCutoffMinutes(process.env.ENTRY_CUTOFF_MINUTES);
// Forced-sale time for a given day (earlier on early-close days).
const forceExitFor = (day) => forceExitMinutesFor(day, EXIT_CFG.forceExitMinutes);
const hhmm = (mins) => `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`;
const EXIT_REPLACE_SECONDS = parseInt(process.env.EXIT_REPLACE_SECONDS || '15', 10);
const ENTRY_TTL_SECONDS = parseInt(process.env.ENTRY_TTL_SECONDS || '120', 10);

const TRADES_FILE = path.join(DATA_DIR, 'trades.jsonl');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const HEARTBEAT_FILE = path.join(DATA_DIR, 'heartbeat');
fs.mkdirSync(DATA_DIR, { recursive: true });

function log(level, msg) { console.log(`${new Date().toISOString()} [${level}] ${msg}`); }
function record(event) {
  // Never throw into the trading path: a disk-full bookkeeping failure
  // after SnapTrade accepted an order must not orphan/delete it.
  try { fs.appendFileSync(TRADES_FILE, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n'); }
  catch (e) {
    log('error', `record failed (${event && event.event}): ${e.message}`);
    alert(`Executor WARNING: trades log write failed: ${e.message}`, 'disk-write', 900000);
  }
}
const round2 = (x) => Math.round(x * 100) / 100;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- state: open positions + per-day risk counters, persisted across restarts
let state = { open: [], days: {} };
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) {}
if (!Array.isArray(state.open)) state.open = [];
if (!state.days) state.days = {};
if (!state.lastSignalAt) state.lastSignalAt = null;
if (!Array.isArray(state.seenMessageIds)) state.seenMessageIds = [];
if (!Array.isArray(state.closedOrderIds)) state.closedOrderIds = [];
function rememberClosedOrders(pos) {
  rememberId(state.closedOrderIds, pos.entryOrderId, 200);
  rememberId(state.closedOrderIds, pos.exitOrderId, 200);
}
function saveState() {
  // Atomic: tmp + rename, so a crash mid-write cannot corrupt state.json
  // and orphan filled positions on boot. Never throws into the trading
  // path; returns false so callers can keep unknown-order flags set.
  try {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
    fs.renameSync(tmp, STATE_FILE);
    return true;
  } catch (e) {
    log('error', `saveState failed: ${e.message}`);
    alert(`Executor WARNING: state save failed: ${e.message}`, 'disk-write', 900000);
    return false;
  }
}
let lastThrottledSave = 0, throttledSaveTimer = null;
function saveStateThrottled() {
  const wait = 2000 - (Date.now() - lastThrottledSave);
  if (wait <= 0) { lastThrottledSave = Date.now(); saveState(); return; }
  if (!throttledSaveTimer) throttledSaveTimer = setTimeout(() => {
    throttledSaveTimer = null; lastThrottledSave = Date.now();
    try { saveState(); } catch (e) { log('warn', `throttled saveState: ${e.message}`); }
  }, wait);
}

function dayKey(date) {
  return date.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
}
function etMinutes(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const h = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24;
  const m = parseInt(parts.find(p => p.type === 'minute').value, 10);
  return h * 60 + m;
}
// Market session, Mon-Fri 09:30-16:00 ET. Signals are recorded for research
// across all of it; new entries stop earlier, see inEntryWindow.
function inTradingWindow(date) {
  const wd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', weekday: 'short' }).format(date);
  if (wd === 'Sat' || wd === 'Sun') return false;
  const mins = etMinutes(date);
  return mins >= 570 && mins < 960;
}
// Entries stop ENTRY_CUTOFF_MINUTES before the forced sale (default 15:30 ET
// against a 15:50 force-exit). Exits are unaffected.
const entryCutoff = (day) => entryCutoffEt(forceExitFor(day), ENTRY_CUTOFF_MINUTES);
function inEntryWindow(date) {
  return inTradingWindow(date) && etMinutes(date) < entryCutoff(dayKey(date));
}
function dayStats(key) {
  if (!state.days[key]) state.days[key] = { losses: 0, wins: 0, dirLosses: {}, taken: 0, skipped: 0, pnl: 0 };
  if (state.days[key].pnl == null) state.days[key].pnl = 0;
  return state.days[key];
}

// Per-OCC exit claim (Dec 22, 2026 duplicate-exit fix): exactly one
// position object may place exit sells for a contract, even if a
// duplicate position object for the same OCC exists with
// exitInFlight=false. Released on close; a claim whose owner left
// state.open is stealable, so same-day re-entry is never blocked.
const exitClaims = createExitClaims();
function claimExit(pos) {
  return exitClaims.claim(pos.occ, pos, (owner) => state.open.includes(owner));
}

// SIGNAL_RE lives in guards.js (tightened numerics + content cap).

function occSymbol(ticker, date, cp, strike) {
  const yy = String(date.getFullYear()).slice(2);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${ticker}${yy}${mm}${dd}${cp === 'CALL' ? 'C' : 'P'}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

async function handleSignal(msg) {
  const content = msg.content || '';
  if (content.length > MAX_SIGNAL_CONTENT) return { action: 'ignored', reason: 'oversized content' };
  const m = parseSignal(content);
  if (!m) {
    // Never swallow a signal-shaped message again (Dec 21, 2026: SAM's
    // +60% -> +50% format change parsed to null with no trace). Log it,
    // record it, alert throttled — but do not trade what we cannot parse.
    if (looksLikeSignal(content) && !msg.historical) {
      record({ event: 'unparseable-signal', messageId: msg.id, author: msg.author || null, content: content.slice(0, 500) });
      log('warn', `UNPARSEABLE signal-shaped message from ${JSON.stringify(msg.author || null)} — format change? Not traded.`);
      alert('Executor WARNING: signal-shaped SAM message failed to parse (format change?) — not traded, check executor log', 'unparseable-signal', 300000);
      return { action: 'ignored', reason: 'unparseable signal (logged + alerted)' };
    }
    return { action: 'ignored', reason: 'not a signal' };
  }
  const [, dir, ticker, cp, strikeS, midS, bidS, askS, tpPctS, tpS] = m;
  const signalTime = new Date(msg.timestamp || msg.discoveredAt || Date.now());
  const base = {
    messageId: msg.id, ticker, dir, cp, strike: parseFloat(strikeS),
    signalTime: signalTime.toISOString(), historical: !!msg.historical,
  };
  state.lastSignalAt = new Date().toISOString();
  // H2 author allowlist: a forged/reposted signal from anyone else in the
  // channel must never trade. Checked before window/staleness skips.
  const authorOk = authorAllowed(msg.author, AUTHOR_ALLOWLIST);
  if (authorOk === false) {
    record({ event: 'skip', reason: 'author not allowlisted', author: msg.author || null, ...base });
    log('warn', `SKIP signal from non-allowlisted author ${JSON.stringify(msg.author || null)}`);
    alert(`Executor REJECTED signal from non-allowlisted author ${JSON.stringify(msg.author || null)} (${ticker} ${cp} ${strikeS}) — not traded`, 'author-reject', 300000);
    saveState();
    return { action: 'ignored', reason: 'author not allowlisted', ...base };
  }
  if (authorOk === null) log('warn', 'SIGNAL_AUTHOR_ALLOWLIST unset — any author accepted, simulated entries only');
  if (msg.historical) { saveState(); return { action: 'ignored', reason: 'historical', ...base }; }
  // Dedupe redeliveries (monitor webhook retries / rescans): same message
  // id never trades twice.
  if (msg.id != null && state.seenMessageIds.includes(String(msg.id))) {
    saveState();
    return { action: 'ignored', reason: 'duplicate message id', ...base };
  }
  rememberId(state.seenMessageIds, msg.id, 500);
  saveState();
  if (msg.edited) return { action: 'ignored', reason: 'edited message', ...base };

  const key = dayKey(signalTime);
  const stats = dayStats(key);
  const occ = occSymbol(ticker, signalTime, cp, parseFloat(strikeS));
  // Signal sanity rails (Dec 20 adversarial review): crossed/zero ask,
  // absurd strike, LONG+PUT mismatch, spread >50% of ask never trade
  // and never reach the recorder subscription.
  const sanity = signalSanity({ dir, ticker, cp, strike: parseFloat(strikeS), bid: parseFloat(bidS), ask: parseFloat(askS) });
  if (sanity) {
    stats.skipped++; saveState();
    record({ event: 'skip', reason: `sanity: ${sanity}`, occ, ...base });
    log('warn', `SKIP ${occ}: sanity: ${sanity}`);
    alert(`Executor REJECTED insane signal ${occ}: ${sanity}`, 'sanity-reject', 300000);
    return { action: 'skipped', reason: `sanity: ${sanity}`, occ, ...base };
  }
  // Bid-path recorder (Dec 20, 2026): every genuine in-window signal is
  // recorded, taken or skipped (incl. QQQ/SPX). Author/historical/
  // dedupe/edited checks above already passed; stale signals are not
  // recorded. Passive: never throws into the trading path.
  const recMeta = {
    messageId: msg.id, occ, ticker, dir, cp, strike: parseFloat(strikeS),
    day: key, signalTime: signalTime.toISOString(),
    signalBid: parseFloat(bidS), signalAsk: parseFloat(askS), mid: parseFloat(midS),
  };
  const recording = inTradingWindow(signalTime) && inTradingWindow(new Date())
    && !isStaleSignal(signalTime, new Date(), 120000);
  if (recording) {
    try { ensureRecorder().noteSignal(recMeta); } catch (e) { log('warn', `recorder noteSignal: ${e.message}`); }
    // Gamma-regime shadow logging: fire-and-forget, never blocks entry.
    try { logGamma(recMeta, { enqueue: (f, o) => ensureRecorder().enqueue(f, o), log }); } catch (_) {}
    // Session-context shadow tagging (Dec 22, 2026): Asia-wide +
    // London-direction-agree tags, fire-and-forget, never gates.
    try { logSession(recMeta, { enqueue: (f, o) => ensureRecorder().enqueue(f, o), log }); } catch (_) {}
  }
  const indexOutcome = (outcome, reason) => {
    if (recording) { try { ensureRecorder().indexSignal(recMeta, outcome, reason); } catch (_) {} }
  };
  if (!TICKERS.includes(ticker)) {
    indexOutcome('ignored', `ticker ${ticker} not allowlisted`);
    return { action: 'ignored', reason: `ticker ${ticker} not allowlisted`, ...base };
  }
  const skip = (reason) => {
    stats.skipped++; saveState();
    record({ event: 'skip', reason, occ, ...base });
    indexOutcome('skipped', reason);
    log('info', `SKIP ${occ}: ${reason}`);
    return { action: 'skipped', reason, occ, ...base };
  };
  if (isStaleSignal(signalTime, new Date(), 120000)) return skip(signalTime.getTime() - Date.now() > 5000 ? 'future-dated signal' : 'stale signal (>120s old)');
  if (!inTradingWindow(signalTime) || !inTradingWindow(new Date())) return skip('outside trading window (Mon-Fri 09:30-16:00 ET)');
  if (!inEntryWindow(signalTime) || !inEntryWindow(new Date())) return skip(`past entry cutoff (${formatEt(entryCutoff(dayKey(signalTime)))} ET, ${ENTRY_CUTOFF_MINUTES}m before force-exit)`);
  if (ticker === 'SPX') return skip('SPX blocked');
  if (state.open.some(p => p.occ === occ)) return skip('already open in this contract (no adds)');
  if (state.open.length >= MAX_OPEN) return skip(`max open positions (${MAX_OPEN})`);
  if (stats.losses >= 2) { alert(`Executor skip ${occ}: two losing trades today — day over`, 'skip-twolosses-'+key, 3600000); return skip('two losing trades today — day over'); }
  if ((stats.dirLosses[dir] || 0) >= 2) { alert(`Executor skip ${occ}: ${dir} direction failed twice today`, 'skip-dir-'+key+dir, 3600000); return skip(`${dir} direction failed twice today`); }

  const entry = parseFloat(askS);
  if (spreadHitsStop({ bid: parseFloat(bidS), ask: entry, stopPct: STOP_PCT })) {
    return skip(`spread too wide for the stop (bid $${bidS} is already ${STOP_PCT * 100}%+ below ask $${askS})`);
  }
  const pre10 = etMinutes(signalTime) < 600;
  const wantLive = live.liveEnabled() && (!pre10 || process.env.LIVE_INCLUDE_PRE10 === '1');
  const cap = ticker === 'SPX' ? parseFloat(process.env.MAX_PREMIUM_SPX_USD || '350') : live.MAX_PREMIUM_USD;
  if (wantLive && cap > 0 && entry * 100 > cap) return skip(`premium $${entry * 100} over cap $${cap}`); // cap 0 = no limit
  const pos = {
    occ, ticker, dir, cp, strike: parseFloat(strikeS),
    qty: 1, entry, mid: parseFloat(midS), bid: parseFloat(bidS),
    tp: round2(entry * (1 + TP_PCT)),
    stop: round2(entry * (1 - STOP_PCT)),
    signalTp: parseFloat(tpS),
    signalTpPct: parseFloat(tpPctS),
    entryTime: signalTime.toISOString(),
    day: key,
    pre10,
    touched30: null,
    peak: entry,
    mode: wantLive ? 'live' : 'shadow',
    occ21: live.occ21(ticker, signalTime, cp, parseFloat(strikeS)),
    // live-exit state (persisted; restored on restart)
    entryConfirmed: false, entryOrderId: null, entryLimit: null,
    fillPrice: null, fillPriceSource: null,
    peakBid: null, trailArmed: false,
    lastBid: null, lastBidAt: null, dataType: null,
    absentCount: 0, seenHeld: false, fillConfirmedAt: null, subscribedAt: null,
    reserved: true, entryPlacedAt: null, entryPlacedUnknown: false,
    entryCancelRequestedAt: null, exitPlacedUnknown: false, exitDeadCount: 0, exitRetryDelayMs: 0,
    exitInFlight: false, exitOrderId: null, exitLimit: null,
    exitReason: null, exitAttempt: 0, exitPlacedAt: null, exitRetryAuthorized: false,
  };
  // Reserve the slot BEFORE the placement await: concurrent/burst signals
  // see this position in max-open / no-duplicate checks immediately.
  // entryPlacedAt + entryPlacedUnknown are persisted WITH the reserve, so
  // a crash during placement restores as a reconcilable unknown order,
  // never as a permanently-reserved orphan (adversarial review #1).
  if (wantLive) {
    pos.entryLimit = round2(entry + live.SLIPPAGE);
    pos.entryPlacedAt = new Date().toISOString();
    pos.entryPlacedUnknown = true;
  }
  state.open.push(pos);
  saveState();
  if (wantLive) {
    const limit = pos.entryLimit;
    let res = null;
    try {
      res = await live.place(pos.occ21, 'BUY_TO_OPEN', limit);
    } catch (e) {
      // A throw does not prove the order never reached the broker
      // (timeout after acceptance). Keep the position as placed-unknown;
      // holdings/recent-orders reconciliation adopts or clears it.
      // NEVER delete a possibly-placed order here.
      record({ event: 'live_entry_place_unknown', occ, limit, error: String(e.message || e).slice(0, 300) });
      log('error', `LIVE ENTRY place outcome unknown ${occ}: ${e.message} — reconciling via holdings/orders`);
      alert(`Executor WARNING: entry place outcome unknown ${occ} limit $${limit}: ${String(e.message).slice(0,200)} — reconciling, slot held`);
    }
    if (res) {
      pos.entryOrderId = res.brokerage_order_id || res.order?.brokerage_order_id || null;
      if (pos.entryOrderId && saveState()) pos.entryPlacedUnknown = false;
      if (!pos.entryOrderId) {
        alert(`Executor WARNING: entry placed but order id unknown ${occ} — confirming via holdings, will not re-place`);
      }
      record({ event: 'live_entry_placed', occ, limit, orderId: pos.entryOrderId, responseKeys: Object.keys(res || {}) });
      log('info', `LIVE ENTRY placed ${occ} x1 limit ${limit} order ${pos.entryOrderId}`);
    }
  }
  pos.reserved = false;
  if (wantLive) stats.taken++; else stats.shadowTaken = (stats.shadowTaken || 0) + 1;
  saveState();
  record({ event: wantLive ? 'live_entry' : 'shadow_entry', ...pos });
  log('info', `${wantLive ? 'LIVE' : 'SHADOW'} ENTRY ${occ} x1 @ ask ${entry} stop ${pos.stop} tp ${pos.tp}${pos.pre10 ? ' (pre-10AM signal)' : ''}`);
  alert(`Executor ${wantLive ? 'LIVE entry placed' : 'shadow entry'}: ${occ} x1 @ ask $${entry} (stop $${pos.stop})`);
  if (wantLive) {
    // Latency (Dec 20, 2026): subscribe IB ticks at placement so data is
    // already flowing when the fill confirms and exits arm; bid handler
    // ignores ticks until entryConfirmed. Unsubscribe happens on close /
    // manual-close / dead-entry paths. Fast-poll fill confirmation.
    if (!live.ENTRY_ONLY) {
      ensureFeed();
      if (!feed.quote(pos.occ)) { feed.subscribe(pos.occ, contractFor(pos)); pos.subscribedAt = Date.now(); saveState(); }
    }
    pollLivePosition(pos).catch(e => log('warn', `live poll ${occ}: ${e.message}`));
    startFastFillPoll(pos);
  }
  indexOutcome(wantLive ? 'live_entry' : 'shadow_entry', null);
  return { action: wantLive ? 'live_entry' : 'shadow_entry', ...pos };
}

// --- shadow exit management via Yahoo 1m bars (approximation) ---
async function fetchBars(occ, dayDate) {
  const start = new Date(dayDate); start.setHours(0, 0, 0, 0);
  const p1 = Math.floor((start.getTime() - 5 * 3600e3) / 1000);
  const p2 = p1 + 2 * 86400;
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${occ}?interval=1m&period1=${p1}&period2=${p2}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) return [];
  const data = await res.json();
  const r = data?.chart?.result?.[0];
  if (!r?.timestamp) return [];
  const q = r.indicators.quote[0];
  const bars = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.high[i] == null) continue;
    bars.push({ t: new Date(r.timestamp[i] * 1000), high: q.high[i], low: q.low[i], close: q.close[i] });
  }
  return bars;
}

function closePosition(pos, exitPrice, reason, exitTime, exitFillSource) {
  const basis = pos.fillPrice != null ? pos.fillPrice : pos.entry;
  const pnl = round2((exitPrice - basis) * 100 * pos.qty);
  const stats = dayStats(pos.day);
  if (pos.mode === 'live') { // shadow closes never score into live risk counters
    if (pnl > 0) stats.wins++;
    else if (pnl < 0) { stats.losses++; stats.dirLosses[pos.dir] = (stats.dirLosses[pos.dir] || 0) + 1; }
    else stats.scratches = (stats.scratches || 0) + 1; // $0 is not a loss
    stats.pnl = round2((stats.pnl || 0) + pnl);
  }
  state.open = state.open.filter(p => p !== pos);
  rememberClosedOrders(pos);
  exitClaims.release(pos.occ, pos);
  saveState();
  releaseFeedSub(pos.occ);
  record({
    event: pos.mode === 'live' ? 'live_exit' : 'shadow_exit',
    occ: pos.occ, exitPrice, reason, exitTime: exitTime.toISOString(), pnl,
    entry: pos.entry, fillPrice: pos.fillPrice, fillPriceSource: pos.fillPriceSource,
    exitFillSource: exitFillSource || null,
    peak: pos.peak, peakBid: pos.peakBid, trailArmed: pos.trailArmed,
    touched30: pos.touched30, pre10: pos.pre10,
  });
  log('info', `${pos.mode === 'live' ? 'LIVE' : 'SHADOW'} EXIT ${pos.occ} @ ${exitPrice} (${reason}) pnl $${pnl}`);
  if (pos.mode === 'live') alert(`Executor exit filled: ${pos.occ} @ $${exitPrice} (${reason}) P&L $${pnl} (fill $${basis})`);
}

let lastShadowPoll = 0;
let killAlerted = false;
let shadowPolling = false;
// Shadow positions poll OUTSIDE the live loop: a slow Yahoo fetch must
// never delay a live force-exit (adversarial review #8).
async function pollShadowPositions() {
  if (shadowPolling) return;
  shadowPolling = true;
  try {
    for (const pos of [...state.open]) {
      try {
        if (pos.reserved || pos.mode === 'live') continue;
        const entryTime = new Date(pos.entryTime);
        const bars = (await fetchBars(pos.occ, entryTime)).filter(b => b.t >= entryTime && dayKey(b.t) === pos.day);
        if (!bars.length) continue;
        let closed = false;
        for (const bar of bars) {
          pos.peak = Math.max(pos.peak, bar.high);
          if (!pos.touched30 && bar.high >= pos.entry * 1.30) {
            pos.touched30 = { at: bar.t.toISOString(), price: bar.high };
          }
          const hitTp = bar.high >= pos.tp;
          const hitStop = bar.low <= pos.stop;
          if (hitTp && hitStop) { closePosition(pos, pos.stop, 'stop (same bar as TP, conservative)', bar.t); closed = true; break; }
          if (hitTp) { closePosition(pos, pos.tp, 'tp', bar.t); closed = true; break; }
          if (hitStop) { closePosition(pos, pos.stop, 'stop', bar.t); closed = true; break; }
        }
        if (closed) continue;
        const last = bars[bars.length - 1];
        const now = new Date();
        const pastForce = dayKey(now) > pos.day || (dayKey(now) === pos.day && etMinutes(now) >= forceExitFor(pos.day) + 5);
        const replayPast = entryTime < new Date(now.getTime() - 6 * 3600e3);
        if (pastForce || replayPast) {
          closePosition(pos, last.close, `force-exit ${hhmm(forceExitFor(pos.day) + 5)}/last print`, last.t);
        } else {
          saveState();
        }
      } catch (e) {
        log('warn', `Shadow exit poll failed for ${pos.occ}: ${e.message}`);
      }
    }
  } finally { shadowPolling = false; }
}
async function pollExitsImpl() {
  try { fs.writeFileSync(HEARTBEAT_FILE, new Date().toISOString()); } catch (_) {} // read by watchdog.js
  ping();
  if (recorder) { try { recorder.sweep(new Date(), etMinutes, dayKey); } catch (e) { log('warn', `recorder sweep: ${e.message}`); } }
  if (killSwitchOn() && !killAlerted) {
    killAlerted = true;
    record({ event: 'kill_switch_detected' });
    alert('Executor KILL switch detected — live trading halted (entries blocked; open positions still monitored)');
  }
  if (!killSwitchOn()) killAlerted = false;
  { // day summary once, at/after force-exit time, if anything traded
    const now = new Date(); const key = dayKey(now); const stats = dayStats(key);
    if (!stats.summarySent && stats.taken > 0 && etMinutes(now) >= forceExitFor(key)) {
      stats.summarySent = true; saveState();
      alert(`Executor day summary ${key}: taken ${stats.taken}, skipped ${stats.skipped}, W ${stats.wins} / L ${stats.losses}, realized P&L $${stats.pnl || 0}, open ${state.open.length}`);
    }
  }
  if (Date.now() - lastShadowPoll >= POLL_SECONDS * 1000) {
    lastShadowPoll = Date.now();
    pollShadowPositions().catch(e => log('warn', `shadow poll: ${e.message}`));
  }
  syncUnderlyingBars();
  // Live positions concurrently: per-position busy guard + poll mutex
  // preserve exit-management safety; one slow broker call (15s timeout)
  // cannot head-of-line block another position's force-exit.
  const livePositions = state.open.filter(pos => !pos.reserved && pos.mode === 'live');
  const results = await runConcurrent(livePositions, pos => pollLivePosition(pos));
  results.forEach((r, i) => {
    if (r.status === 'rejected') log('warn', `Exit poll failed for ${livePositions[i].occ}: ${r.reason && r.reason.message}`);
  });
}

// Global poll mutex: overlapping pollExits() runs (5s interval + /signal
// trigger) must never both enter exit cancel/replace and double-sell.
const pollMutex = createMutex();
async function pollExits() {
  const r = await pollMutex.runExclusive(() => pollExitsImpl());
  if (!r.ran) log('warn', 'pollExits skipped: previous poll still running');
}

// --- live positions ---
let feed = null;
let recorder = null;
function ensureRecorder() {
  ensureFeed();
  if (recorder) return recorder;
  recorder = new BidPathRecorder({
    dataDir: DATA_DIR,
    feed,
    contractFor,
    // A contract held by a live position is never evicted/unsubscribed
    // by the recorder; recorder subs share the position's subscription.
    isProtected: (occ) => state.open.some(p => p.occ === occ && p.mode === 'live'),
    maxSubs: parseInt(process.env.RECORDER_MAX_SUBS || '40', 10),
    log,
  });
  return recorder;
}
// Unsubscribe only when neither another open position nor the recorder
// still needs ticks for this contract.
function releaseFeedSub(occ) {
  if (!feed) return;
  if (state.open.some(p => p.occ === occ)) return;
  if (recorder && recorder.wantsTicks(occ)) return;
  feed.unsubscribe(occ);
}
function ensureFeed() {
  if (feed) return feed;
  feed = new IBFeed();
  feed.on('bid', (key, bid) => {
    const pos = state.open.find(p => p.occ === key && p.mode === 'live');
    if (!pos || bid == null) return;
    pos.lastBid = bid;
    pos.lastBidAt = Date.now();
    const q = feed.quote(key);
    if (q) pos.dataType = q.dataType;
    if (live.ENTRY_ONLY || !pos.entryConfirmed || pos.exitInFlight) return;
    applyDecision(pos, bid, new Date());
  });
  feed.on('tick', (key, bid, ask) => {
    if (!recorder) return;
    const q = feed.quote(key);
    recorder.onTick(key, bid, ask, q ? q.dataType : null);
  });
  feed.on('bar', (symbol) => {
    for (const pos of state.open) if (pos.ticker === symbol) checkUnderlying(pos);
  });
  feed.on('dataType', (key, type) => {
    const pos = state.open.find(p => p.occ === key);
    if (pos) { pos.dataType = type; saveStateThrottled(); }
    if (type !== 1) {
      record({ event: 'ib_data_unhealthy', occ: key, reason: `marketDataType=${type} (not live)`, dataType: type });
      log('error', `IB DATA UNHEALTHY ${key}: marketDataType=${type}, exits will not trigger on this data`);
      // An open trade gets its own message from checkProtection().
      if (!state.open.some(p => p.occ === key && p.mode === 'live')) alert(`Executor WARNING: IB is sending delayed or frozen prices (${contractName(key)}). Stops won't work on new trades until live prices are back.`, 'ib-delayed', 300000);
    }
  });
  feed.on('ibError', (code, message, key) => {
    record({ event: 'ib_error', occ: key, code, message: String(message).slice(0, 200) });
  });
  feed.on('disconnected', () => {
    for (const p of state.open) { p.dataType = null; } // fresh dataType event required after reconnect
    const openLive = state.open.filter(p => p.mode === 'live' && p.entryConfirmed);
    if (openLive.length) {
      record({ event: 'ib_data_unhealthy', reason: 'IB disconnected with open live positions', open: openLive.map(p => p.occ) });
      log('error', `IB DISCONNECTED with ${openLive.length} open live position(s) — stop/trail cannot trigger until reconnect`);
    }
  });
  feed.start();
  return feed;
}

function applyDecision(pos, bid, now) {
  const d = decideExit(pos, bid, now, EXIT_CFG);
  let changed = false;
  if (d.trailArmed && !pos.trailArmed) {
    pos.trailArmed = true; changed = true;
    record({ event: 'live_trail_armed', occ: pos.occ, bid, fillPrice: pos.fillPrice, peakBid: d.peakBid });
    log('info', `TRAIL ARMED ${pos.occ} bid ${bid} fill ${pos.fillPrice}`);
  }
  if (d.peakBid != null && d.peakBid !== pos.peakBid) { pos.peakBid = d.peakBid; changed = true; }
  if (!pos.touched30 && pos.trailArmed) pos.touched30 = { at: now.toISOString(), price: bid };
  if (changed) saveStateThrottled(); // peak-bid ticks: atomic but throttled
  if (d.exit) {
    triggerExit(pos, d.exit, bid).catch(e => log('error', `triggerExit ${pos.occ}: ${e.message}`));
  }
  return d;
}

// --- underlying-level exits (off unless UNDERLYING_* is set) ---
function syncUnderlyingBars() {
  if (!UNDERLYING_ON || !feed) return;
  const now = new Date(); const today = dayKey(now);
  feed.syncBars(new Set(state.open.filter(p => p.mode === 'live' && p.day === today).map(p => p.ticker)));
}
// Checked on every completed ETF bar and on each poll. Missing or stale
// bars never sell; they alert, and the option-price exits carry on.
function checkUnderlying(pos) {
  if (!UNDERLYING_ON || pos.mode !== 'live' || !pos.entryConfirmed || pos.exitInFlight || !state.open.includes(pos)) return;
  const now = new Date();
  if (dayKey(now) !== pos.day || !inTradingWindow(now)) return;
  const d = decideUnderlyingExit(pos, feed.completedBars(pos.ticker), now, UNDERLYING_CFG);
  pos.underlying = { entrySpot: d.entrySpot, spot: d.spot, stopLevel: d.stopLevel, vwap: d.vwap, blind: d.blind };
  if (d.blind) {
    if (!pos.underlyingBlindSince) pos.underlyingBlindSince = Date.now();
    if (Date.now() - pos.underlyingBlindSince >= 60000 && Date.now() - (pos.underlyingBlindAlertedAt || 0) >= 300000) {
      pos.underlyingBlindAlertedAt = Date.now();
      const why = [d.blind, feed.barsError(pos.ticker)].filter(Boolean).join('; ');
      record({ event: 'underlying_blind', occ: pos.occ, reason: why });
      log('error', `UNDERLYING BLIND ${pos.occ}: ${why} — option stop/trail/force-exit still active`);
      alert(`Executor WARNING: no usable ${pos.ticker} price bars for ${pos.occ} (${why}) — underlying exit inactive, option stop/trail/force-exit still active`, 'underlying-blind-' + pos.occ, 300000);
    }
  } else pos.underlyingBlindSince = null;
  if (!d.exit) return;
  record({ event: 'underlying_exit', occ: pos.occ, reason: d.exit, ...pos.underlying });
  triggerExit(pos, d.exit, pos.lastBid).catch(e => log('error', `triggerExit ${pos.occ}: ${e.message}`));
}

// Matching recent orders for reconciliation (entry BUY* / exit SELL*).
// Returns { ok, orders: [{id, cls, filledQty, raw}] }; ok=false on lookup
// failure (caller must watch, never clear/re-place on failed lookup).
async function matchingOrders(pos, side) {
  try {
    const all = await live.recentOrders();
    const orders = (all || [])
      .filter(o => orderMatchesOcc(o, pos.occ))
      .filter(o => {
        const a = String(o.action || '').toUpperCase();
        return side === 'BUY' ? a.includes('BUY') : a.includes('SELL');
      })
      .map(o => ({ id: o.brokerage_order_id || null, cls: classifyOrderStatus(o.status), status: o.status || null, filledQty: filledQty(o), raw: o }));
    return { ok: true, orders: excludeClosedOrders(orders, state.closedOrderIds) };
  } catch (e) {
    log('warn', `recent orders lookup failed ${pos.occ}: ${e.message}`);
    return { ok: false, orders: [] };
  }
}

async function isHeld(pos) {
  const held = positionHeld(await live.positions(), pos.occ);
  if (held && !pos.seenHeld) { pos.seenHeld = true; pos.absentCount = 0; saveState(); }
  return held;
}
// Manual-close is only safe once the position was actually seen held and
// the fill is >5 min old: SnapTrade positions lag same-day Wealthsimple
// activity, so early absences prove nothing.
function canManualClose(pos) {
  if (!pos.seenHeld) return false;
  const since = pos.fillConfirmedAt ? Date.now() - new Date(pos.fillConfirmedAt).getTime() : Infinity;
  return since >= 5 * 60000;
}

function closeManual(pos, reason) {
  state.open = state.open.filter(p => p !== pos);
  rememberClosedOrders(pos);
  exitClaims.release(pos.occ, pos);
  saveState();
  releaseFeedSub(pos.occ);
  record({ event: 'manual_exit_detected', occ: pos.occ, reason, entry: pos.entry, entryLimit: pos.entryLimit, fillPrice: pos.fillPrice, peakBid: pos.peakBid, trailArmed: pos.trailArmed });
  log('info', `MANUAL EXIT detected ${pos.occ} (${reason}) — slot freed, P&L not scored by executor`);
  alert(`Executor: manual exit detected ${pos.occ} (${reason}) — slot freed`);
}

async function placeExitOrder(pos, attempt) {
  // exitPlacedUnknown was persisted BEFORE this call (triggerExit), so a
  // crash during placement restores as unknown, never as retryable.
  const res = await live.place(pos.occ21, 'SELL_TO_CLOSE', null); // MARKET sell
  pos.exitOrderId = res.brokerage_order_id || res.order?.brokerage_order_id || null;
  pos.exitLimit = null; // market exit: no limit price
  pos.exitAttempt = attempt;
  // Clear unknown only once the order id is durably saved; if the save
  // fails, unknown stays set (persisted pre-place) and reconciliation
  // adopts the order instead of re-placing.
  if (pos.exitOrderId && saveState()) pos.exitPlacedUnknown = false;
  else if (!pos.exitOrderId) alert(`Executor WARNING: exit placed but order id unknown ${pos.occ} — will not re-place blindly; watching holdings`);
  saveState();
  record({ event: 'live_exit_placed', occ: pos.occ, reason: pos.exitReason, orderType: 'MARKET', attempt, orderId: pos.exitOrderId, lastBid: pos.lastBid, peakBid: pos.peakBid, fillPrice: pos.fillPrice });
  log('info', `LIVE EXIT placed ${pos.occ} (${pos.exitReason}) attempt ${attempt} MARKET order ${pos.exitOrderId}`);
}

async function triggerExit(pos, reason, bid, attempt) {
  if (pos.exitInFlight) return;
  // Per-OCC claim: a duplicate position object for this contract must
  // not place a second exit sell (Dec 22, 2026 defense in depth).
  // Blocked positions keep exitInFlight=false so their exit decision
  // re-fires once the claim owner closes; record/alert throttled.
  if (!claimExit(pos)) {
    if (!pos.exitBlockedAlertedAt || Date.now() - pos.exitBlockedAlertedAt > 300000) {
      pos.exitBlockedAlertedAt = Date.now();
      record({ event: 'live_exit_duplicate_blocked', occ: pos.occ, reason });
      log('error', `EXIT BLOCKED ${pos.occ} (${reason}): another open position object holds the exit claim for this contract — no second sell`);
      alert(`Executor WARNING: duplicate exit blocked for ${pos.occ} (${reason}) — another position object holds the exit claim; no second sell placed`, 'exit-duplicate-' + pos.occ, 300000);
    }
    return;
  }
  // Claim the exit FULLY and synchronously, before any await
  // (Dec 22, 2026 root-cause fix): exitPlacedUnknown + exitPlacedAt
  // used to be set only after the pre-place holdings check, so a 5s
  // poll landing in that window saw "in flight, no order id, not
  // unknown, no placed-at", treated placement as definitively failed,
  // reset exitInFlight and re-triggered — two MARKET sells for
  // SPY 726C (one filled, duplicate rejected for insufficient shares).
  // With unknown set at claim time, manageExitOrder reconciles/watches
  // during the window and can never re-place. A crash in the window
  // restores as unknown and reconciles before any sell.
  pos.exitInFlight = true; // persisted before any await: restart-safe
  pos.exitReason = reason;
  pos.exitPlacedUnknown = true;
  pos.exitOrderId = null;
  pos.exitAttempt = attempt || 1;
  pos.exitPlacedAt = new Date().toISOString();
  pos.exitRetryAuthorized = false;
  saveState();
  record({ event: 'live_exit_trigger', occ: pos.occ, reason, bid, peakBid: pos.peakBid, trailArmed: pos.trailArmed, fillPrice: pos.fillPrice, entry: pos.entry, dataType: pos.dataType });
  log('info', `EXIT TRIGGER ${pos.occ} (${reason}) bid ${bid} peak ${pos.peakBid} fill ${pos.fillPrice}`);
  alert(`Executor exit triggered: ${pos.occ} (${reason}) bid $${bid} peak $${pos.peakBid} fill $${pos.fillPrice}`);
  try {
    // Re-check holdings immediately before selling: no double-sell if Sai
    // already exited manually.
    let held = true;
    try { held = await isHeld(pos); } catch (e) { log('warn', `pre-exit positions check failed ${pos.occ}: ${e.message} (proceeding)`); }
    if (!held && canManualClose(pos)) { closeManual(pos, `position gone before ${reason} exit placed`); return; }
    if (!held) log('warn', `${pos.occ} not in positions feed but never seen held / fill <5m — selling anyway (feed lag assumed)`);
    // Persist unknown BEFORE the place call (adversarial review #2);
    // already set at claim time above — re-assert and refresh the
    // placed-at clock so the 60s reconciliation grace runs from the
    // actual place call, not from the holdings check.
    pos.exitPlacedUnknown = true;
    pos.exitOrderId = null;
    pos.exitAttempt = attempt || 1;
    pos.exitPlacedAt = new Date().toISOString();
    saveState();
    await placeExitOrder(pos, attempt || 1);
  } catch (e) {
    record({ event: 'live_exit_place_failed', occ: pos.occ, reason, error: String(e.message || e).slice(0, 300) });
    log('error', `LIVE EXIT place outcome unknown ${pos.occ}: ${e.message}`);
    alert(`Executor WARNING: exit place outcome unknown ${pos.occ} (${reason}): ${String(e.message).slice(0,200)} — reconciling before any re-place`);
    // exitPlacedUnknown stays true: the order may have reached the
    // broker. manageExitOrder reconciles holdings/orders and only
    // re-places after grace if still held with no working sell.
    pos.exitOrderId = null;
    saveState();
  }
}

function guardedExitFill(pos, rawFill) {
  if (rawFill == null) return null;
  const g = guardExitFillPrice(rawFill, { lastBid: pos.lastBid, fill: pos.fillPrice, entry: pos.entry });
  if (g.adjusted) {
    record({ event: 'exit_fill_price_adjusted', occ: pos.occ, rawFill, adjusted: g.adjusted, used: g.price });
    alert(`Executor WARNING: exit execution_price $${rawFill} implausible for ${pos.occ} — using $${g.price} (${g.adjusted})`, 'fill-guard-' + pos.occ, 3600000);
  }
  return g.price;
}

// Manage a working market exit order: fill / dead (backoff retry) / resting alert.
async function manageExitOrder(pos, now) {
  if (!pos.exitOrderId) {
    // Dec 22, 2026: never infer "placement failed" from missing order
    // id alone — that inference re-triggered a live exit mid-placement
    // and double-sold. Retry only on explicit dead-order authorization
    // (backoff elapsed) or a provably stale legacy state; reconcile
    // when placement may have reached the broker; otherwise watch.
    const manageAction = exitManageDecision(pos, now.getTime(), { replaceSeconds: EXIT_REPLACE_SECONDS });
    if (manageAction === 'reconcile-unknown') {
      // Exit may have been placed (crash/throw/id-unknown): reconcile
      // holdings + recent sell orders. NEVER re-place while unknown;
      // one re-place only after 60s grace, still held, no working sell.
      let held = null;
      try { held = await isHeld(pos); } catch (e) { log('warn', `positions check failed ${pos.occ}: ${e.message}`); }
      const look = await matchingOrders(pos, 'SELL');
      // Missing placed-at = just claimed, never "infinitely old":
      // Infinity here would skip the 60s grace and replace blindly.
      const ageMs = pos.exitPlacedAt ? now - new Date(pos.exitPlacedAt) : 0;
      const decision = held == null ? 'watch'
        : exitUnknownDecision({ held, seenHeld: pos.seenHeld, orders: look.orders, lookupOk: look.ok, ageMs, graceMs: 60000 });
      if (decision === 'adopt-order') {
        const o = look.orders.find(x => x.id && (x.cls === 'working' || x.cls === 'partial' || x.cls === 'unknown'));
        if (o) {
          pos.exitOrderId = o.id;
          if (saveState()) pos.exitPlacedUnknown = false;
          record({ event: 'live_exit_order_adopted', occ: pos.occ, orderId: o.id, status: o.status });
          log('warn', `adopted working exit order ${pos.occ} id ${o.id} status ${o.status}`);
          alert(`Executor: adopted working exit order for ${pos.occ} after reconciliation — monitoring, no second sell`);
          return;
        }
        urgent(`Executor WARNING: exit order unknown and ${pos.occ} still held — check Wealthsimple manually`, 'exit-unknown-' + pos.occ, 300000);
        return;
      }
      if (decision === 'close-gone') {
        const exec = look.orders.find(x => x.cls === 'filled');
        const fill = exec ? guardedExitFill(pos, live.extractFillPrice(exec.raw)) : null;
        if (exec && exec.id) pos.exitOrderId = exec.id;
        closePosition(pos, fill != null ? fill : (pos.lastBid != null ? pos.lastBid : pos.entry),
          `live ${pos.exitReason} reconciled (holdings gone)`, now,
          fill != null ? 'execution_price (reconciled)' : 'last bid (exit reconciled, no fill price)');
        return;
      }
      if (decision === 'replace') {
        if (!claimExit(pos)) {
          alert(`Executor WARNING: exit replacement blocked for ${pos.occ} — another position object holds the exit claim; no second sell placed`, 'exit-duplicate-' + pos.occ, 300000);
          return;
        }
        alert(`Executor WARNING: exit unknown >60s, ${pos.occ} still held, no working sell found — placing one replacement market sell`, 'exit-replace-' + pos.occ, 300000);
        record({ event: 'live_exit_unknown_replace', occ: pos.occ, ageMs });
        pos.exitPlacedUnknown = false;
        pos.exitInFlight = false; saveState();
        await triggerExit(pos, pos.exitReason || 'force-exit', pos.lastBid, (pos.exitAttempt || 0) + 1);
        return;
      }
      // Within the 60s grace this is usually a normal placement still
      // in flight (claim -> holdings check -> place): watch silently.
      // Past grace with no resolution, alert for a manual check.
      if (ageMs >= 60000) {
        urgent(`Executor WARNING: exit order id unknown and ${pos.occ} reconciliation pending — check Wealthsimple manually`, 'exit-unknown-' + pos.occ, 300000);
      }
      return;
    }
    if (manageAction === 'retry' || manageAction === 'retry-stale') {
      if (!claimExit(pos)) {
        alert(`Executor WARNING: exit retry blocked for ${pos.occ} — another position object holds the exit claim; no second sell placed`, 'exit-duplicate-' + pos.occ, 300000);
        return;
      }
      if (manageAction === 'retry-stale') {
        record({ event: 'live_exit_stale_retry', occ: pos.occ, exitPlacedAt: pos.exitPlacedAt });
        log('warn', `exit state stale >5m with no order id/unknown flag ${pos.occ} — placement provably not in flight, retrying once`);
        alert(`Executor WARNING: exit for ${pos.occ} stuck >5m with no order id — retrying market sell once`, 'exit-stale-' + pos.occ, 300000);
      }
      pos.exitInFlight = false; saveState();
      await triggerExit(pos, pos.exitReason || 'force-exit', pos.lastBid, (pos.exitAttempt || 0) + 1);
      return;
    }
    // 'watch': dead-order backoff still running (normal, silent), or a
    // transient/legacy state that must not re-place (Dec 22, 2026).
    if (!pos.exitRetryAuthorized) {
      alert(`Executor WARNING: exit in flight for ${pos.occ} with no order id and no unknown flag — watching, NOT re-placing`, 'exit-watch-' + pos.occ, 300000);
    }
    return;
  }
  if (pos.exitPlacedUnknown) pos.exitPlacedUnknown = false; // id known in memory; status path governs
  let st;
  try { st = await live.orderStatus(pos.exitOrderId); }
  catch (e) { log('warn', `exit status check failed ${pos.occ}: ${e.message}`); return; }
  const cls = classifyOrderStatus(st && st.status);
  const fq = filledQty(st);
  if (cls === 'filled' || (cls === 'partial' && fq != null && fq >= 1)) {
    const fill = guardedExitFill(pos, live.extractFillPrice(st));
    closePosition(pos, fill != null ? fill : (pos.lastBid != null ? pos.lastBid : pos.entry), `live ${pos.exitReason} filled`, now,
      fill != null ? 'execution_price' : 'last bid (no execution_price)');
    return;
  }
  if (cls === 'partial') {
    alert(`Executor WARNING: exit PARTIALLY filled ${pos.occ} filledQty=${fq} status=${st.status} — remainder still working, monitoring`, 'exit-partial-' + pos.occ, 300000);
    return;
  }
  if (cls === 'dead') {
    record({ event: 'live_exit_order_dead', occ: pos.occ, orderId: pos.exitOrderId, status: st.status || null, attempt: pos.exitAttempt });
    log('warn', `exit order dead ${pos.occ}: ${st.status}`);
    alert(`Executor exit order DEAD: ${pos.occ} status ${st.status} — retrying with backoff`, 'exit-dead-' + pos.occ, 300000);
    pos.exitOrderId = null;
    pos.exitPlacedUnknown = false;
    // The ONLY path that authorizes manageExitOrder to re-place: the
    // broker proved this exit order dead. Cleared at the next claim.
    pos.exitRetryAuthorized = true;
    pos.exitDeadCount = (pos.exitDeadCount || 0) + 1;
    pos.exitRetryDelayMs = Math.min(60000, 10000 * 2 ** (pos.exitDeadCount - 1)); // 10s,20s,40s,60s cap
    pos.exitPlacedAt = new Date().toISOString(); // backoff clock; retry via no-order branch
    saveState();
    try { if (!(await isHeld(pos)) && canManualClose(pos)) { closeManual(pos, 'position gone after exit order died'); return; } }
    catch (e) { log('warn', `positions check failed ${pos.occ}: ${e.message}`); }
    return;
  }
  if (cls === 'unknown') {
    // Fail-safe: unknown/missing status = still working. Never close.
    alert(`Executor WARNING: exit order status unknown ${pos.occ} status=${JSON.stringify(st && st.status || null)} — treating as working`, 'exit-status-unknown-' + pos.occ, 300000);
  }
  const ageMs = now - new Date(pos.exitPlacedAt || now);
  if (ageMs >= EXIT_REPLACE_SECONDS * 1000) {
    record({ event: 'live_exit_resting', occ: pos.occ, orderId: pos.exitOrderId, ageMs, status: st.status || null });
    log('warn', `market exit resting unfilled ${Math.round(ageMs / 1000)}s ${pos.occ} status ${st.status} — alerting, not replacing`);
    urgent(`Executor WARNING: MARKET exit resting unfilled ${Math.round(ageMs / 1000)}s ${pos.occ} (${pos.exitReason}) status ${st.status} — check Wealthsimple; no second sell placed`, 'exit-resting-' + pos.occ, 300000);
  }
}

async function confirmEntry(pos) {
  const st = await live.orderStatus(pos.entryOrderId);
  const cls = classifyOrderStatus(st && st.status);
  const fq = filledQty(st);
  if (cls === 'filled' || (cls === 'partial' && fq != null && fq >= 1)) {
    const rawFill = live.extractFillPrice(st);
    const g = guardFillPrice(rawFill, { limit: pos.entryLimit, ask: pos.entry, fallback: pos.entry });
    pos.entryConfirmed = true;
    pos.entryPlacedUnknown = false;
    pos.fillConfirmedAt = new Date().toISOString();
    pos.fillPrice = g.price;
    pos.fillPriceSource = rawFill == null ? 'signal ask (no execution_price)'
      : g.adjusted ? `execution_price ${g.adjusted} (raw ${rawFill})` : 'execution_price';
    if (g.adjusted && rawFill != null) {
      record({ event: 'entry_fill_price_adjusted', occ: pos.occ, rawFill, adjusted: g.adjusted, used: g.price });
      alert(`Executor WARNING: entry execution_price $${rawFill} implausible for ${pos.occ} — using $${g.price} (${g.adjusted}) for stop/trail`, 'fill-guard-' + pos.occ, 3600000);
    }
    saveState();
    record({ event: 'live_entry_filled', occ: pos.occ, orderId: pos.entryOrderId, status: st.status, fillPrice: pos.fillPrice, fillPriceSource: pos.fillPriceSource });
    log('info', `LIVE ENTRY filled ${pos.occ} @ ${pos.fillPrice} (${pos.fillPriceSource})`);
    alert(`Executor entry filled: ${pos.occ} @ $${pos.fillPrice}`);
    return 'filled';
  }
  if (cls === 'dead') return 'dead';
  if (cls === 'partial') {
    alert(`Executor WARNING: entry PARTIALLY filled ${pos.occ} filledQty=${fq} status=${st.status} — monitoring remainder`, 'entry-partial-' + pos.occ, 300000);
  } else if (cls === 'unknown') {
    alert(`Executor WARNING: entry order status unknown ${pos.occ} status=${JSON.stringify(st && st.status || null)} — treating as working`, 'entry-status-unknown-' + pos.occ, 300000);
  }
  return 'working'; // working/partial/unknown; CANCEL_PENDING is NOT dead
}

// Entry still unconfirmed: enforce TTL (cancel unfilled > ENTRY_TTL_SECONDS
// or within 5 min of force-exit / next day) so a stale limit cannot fill hours later
// and force-exit is never blocked by a working entry. Cancel is never
// assumed: status is re-checked; filled-during-cancel proceeds as filled;
// unconfirmed cancel keeps watching and retries (throttled) with alerts.
// Returns 'filled' | 'dead' | 'working'.
async function manageUnconfirmedEntry(pos, now) {
  if (!pos.entryOrderId) {
    // Placed but id unknown (or crash mid-placement): reconcile holdings
    // + recent buy orders. Adopt if held/working; clear only when
    // definitely no order and not held (after grace for feed lag).
    let held = null;
    try { held = await isHeld(pos); } catch (err) { log('warn', `Positions check failed ${pos.occ}: ${err.message}`); }
    const look = await matchingOrders(pos, 'BUY');
    const ageMs = now - new Date(pos.entryPlacedAt || pos.entryTime);
    const decision = held == null ? 'watch'
      : bootEntryDecision({ held, orders: look.orders, lookupOk: look.ok });
    if (decision === 'adopt') {
      const exec = look.orders.find(o => o.cls === 'filled');
      const rawFill = exec ? live.extractFillPrice(exec.raw) : null;
      const g = guardFillPrice(rawFill, { limit: pos.entryLimit, ask: pos.entry, fallback: pos.entry });
      pos.entryConfirmed = true;
      pos.entryPlacedUnknown = false;
      pos.seenHeld = true;
      pos.fillConfirmedAt = new Date().toISOString();
      pos.fillPrice = g.price;
      pos.fillPriceSource = rawFill == null ? 'signal ask (entry reconciled via holdings)'
        : g.adjusted ? `execution_price ${g.adjusted} (raw ${rawFill})` : 'execution_price (reconciled)';
      if (exec && exec.id) pos.entryOrderId = exec.id;
      saveState();
      record({ event: 'live_entry_filled', occ: pos.occ, fillPrice: pos.fillPrice, fillPriceSource: pos.fillPriceSource });
      alert(`Executor entry reconciled via holdings: ${pos.occ} @ $${pos.fillPrice} — exits armed`);
      return 'filled';
    }
    if (decision === 'clear' && ageMs > 180000) {
      record({ event: 'live_entry_unknown_cleared', occ: pos.occ, ageMs });
      alert(`Executor: entry unknown for ${pos.occ} cleared — no order found and not held after ${Math.round(ageMs/1000)}s; slot freed`);
      return 'dead';
    }
    const working = look.orders.find(o => o.id && (o.cls === 'working' || o.cls === 'partial' || o.cls === 'unknown'));
    if (working) {
      pos.entryOrderId = working.id;
      if (saveState()) pos.entryPlacedUnknown = false;
      record({ event: 'live_entry_order_adopted', occ: pos.occ, orderId: working.id, status: working.status });
      log('warn', `adopted working entry order ${pos.occ} id ${working.id} status ${working.status}`);
      // fall through to status/TTL management below
    } else {
      if (ageMs > 10 * 60000) {
        alert(`Executor WARNING: entry order id unknown and ${pos.occ} not held after 10m — check Wealthsimple; slot held`, 'entry-unknown-' + pos.occ, 900000);
      }
      return 'working';
    }
  }
  let r;
  try { r = await confirmEntry(pos); pos.entryStatusErrorStreak = 0; }
  catch (err) {
    pos.entryStatusErrorStreak = (pos.entryStatusErrorStreak || 0) + 1;
    if (isRateLimitError(err)) { pos.entryRateLimited = true; log('warn', `Entry status rate-limited ${pos.occ} — fast poll stops, 5s poll continues`); }
    log('warn', `Entry status check failed ${pos.occ}: ${err.message}`); return 'working';
  }
  if (r !== 'working') return r;
  const ageMs = now - new Date(pos.entryPlacedAt || pos.entryTime);
  const pastTtl = ageMs > ENTRY_TTL_SECONDS * 1000
    || dayKey(now) > pos.day
    || (dayKey(now) === pos.day && etMinutes(now) >= forceExitFor(pos.day) - 5);
  if (!pastTtl) return 'working';
  const sinceCancel = pos.entryCancelRequestedAt ? now - new Date(pos.entryCancelRequestedAt) : Infinity;
  if (sinceCancel < 30000) return 'working'; // cancel already requested; keep watching
  pos.entryCancelRequestedAt = now.toISOString(); saveState();
  record({ event: 'live_entry_ttl_cancel', occ: pos.occ, orderId: pos.entryOrderId, ageMs });
  log('warn', `entry unfilled ${Math.round(ageMs / 1000)}s ${pos.occ}: cancelling (TTL)`);
  alert(`Executor: cancelling unfilled entry ${pos.occ} after ${Math.round(ageMs / 1000)}s (TTL)`, 'entry-ttl-' + pos.occ, 3600000);
  try { await live.cancel(pos.entryOrderId); }
  catch (e) {
    record({ event: 'live_entry_cancel_failed', occ: pos.occ, orderId: pos.entryOrderId, error: String(e.message || e).slice(0, 300) });
    alert(`Executor WARNING: entry cancel FAILED ${pos.occ}: ${String(e.message).slice(0,200)} — still watching, will retry`, 'entry-cancel-fail-' + pos.occ, 300000);
    return 'working';
  }
  try {
    const r2 = await confirmEntry(pos);
    if (r2 === 'dead') return 'dead';
    if (r2 === 'filled') return 'filled';
  } catch (err) { log('warn', `Entry status re-check failed ${pos.occ}: ${err.message}`); }
  return 'working'; // cancel unconfirmed: never assume, keep watching
}

let lastUnhealthyRecord = 0;
// Message the user when price-based exits can't sell this trade, so they
// can close it by hand, and again when they can. Short gaps (a reconnect, or
// the first seconds after a fill) are not reported.
const BLIND_GRACE_MS = 20000;
const blindTrades = new WeakMap(); // pos -> { since, told }
function checkProtection(pos, unhealthy, noTicks) {
  const b = blindTrades.get(pos);
  if (!unhealthy) {
    // Healthy again only once a new price has actually arrived.
    if (b && pos.lastBidAt > b.since) {
      blindTrades.delete(pos);
      if (b.told) alert(`Executor: live prices are back for ${contractName(pos.occ)}. Its stop is working again.`);
    }
    return;
  }
  if (!b) blindTrades.set(pos, { since: Date.now(), told: false });
  const cur = blindTrades.get(pos);
  if (!noTicks && Date.now() - cur.since < BLIND_GRACE_MS) return;
  cur.told = true;
  const why = !feed.connected ? 'IB Gateway is disconnected'
    : pos.dataType != null && pos.dataType !== 1 ? 'IB is sending delayed or frozen prices'
    : 'no live prices are arriving';
  const fill = pos.fillPrice != null ? pos.fillPrice : pos.entry;
  const last = pos.lastBid != null && pos.lastBidAt ? ` Last bid $${pos.lastBid.toFixed(2)} at ${hhmm(etMinutes(new Date(pos.lastBidAt)))} ET.` : '';
  urgent(`**${contractName(pos.occ)} has no working stop: ${why}.** Bought at $${fill.toFixed(2)}, stop $${(fill * (1 - EXIT_CFG.stopPct)).toFixed(2)}.${last} Close it in Wealthsimple if you don't want to wait. Otherwise only the timed sale at ${hhmm(forceExitFor(pos.day))} ET will sell it.`, 'blind-' + pos.occ, 300000);
}
const busyPositions = new Set();
async function pollLivePosition(pos) {
  if (pos.reserved || busyPositions.has(pos.occ)) return; // per-position busy guard
  busyPositions.add(pos.occ);
  try { await pollLivePositionImpl(pos); }
  finally { busyPositions.delete(pos.occ); }
}

// Fast fill confirmation (Dec 20, 2026): poll order status every ~500ms
// for the first 30s after placement so stop/trail arm seconds sooner
// than the 5s poll allows. Goes through pollLivePosition, so the
// per-position busy guard prevents any concurrent re-entry; stops on
// fill/dead/removal, on rate-limit, or after 30s (5s poll takes over).
const fastPolling = new Set();
function startFastFillPoll(pos) {
  if (fastPolling.has(pos.occ) || pos.entryConfirmed) return;
  if (!pos.entryOrderId) return; // id-unknown confirms via holdings on 5s poll only
  fastPolling.add(pos.occ);
  const startedAt = pos.entryPlacedAt ? new Date(pos.entryPlacedAt).getTime() : Date.now();
  const step = async () => {
    const done = pos.entryConfirmed || pos.exitInFlight || !state.open.includes(pos);
    const delay = done ? null : fastPollDelay({
      elapsedMs: Date.now() - startedAt,
      errorStreak: pos.entryStatusErrorStreak || 0,
      rateLimited: !!pos.entryRateLimited,
    });
    if (delay == null) { fastPolling.delete(pos.occ); return; }
    await sleep(delay + Math.floor(Math.random() * 100)); // jitter
    if (!pos.entryConfirmed && !pos.exitInFlight && state.open.includes(pos)) {
      await pollLivePosition(pos).catch(e => log('warn', `fast fill poll ${pos.occ}: ${e.message}`));
    }
    step();
  };
  step();
}

async function pollLivePositionImpl(pos) {
  const now = new Date();
  if (live.ENTRY_ONLY) {
    // Sai handles exits manually. Executor only confirms the entry fill,
    // then watches positions so a manual exit frees the slot.
    if (!pos.entryConfirmed) {
      const r = await manageUnconfirmedEntry(pos, now);
      if (r === 'dead') closeManual(pos, 'entry order rejected/cancelled/expired');
      return;
    }
    if (dayKey(now) > pos.day) { closeManual(pos, 'day rollover / expiry'); return; }
    try {
      if (await isHeld(pos)) { if (pos.absentCount) { pos.absentCount = 0; saveState(); } }
      else if (canManualClose(pos) && ++pos.absentCount >= 3) { closeManual(pos, 'position no longer held'); return; }
      else saveState();
    } catch (err) { log('warn', `Positions check failed ${pos.occ}: ${err.message}`); }
    return;
  }

  // Live auto-exits.
  ensureFeed();
  if (pos.exitInFlight) { await manageExitOrder(pos, now); return; }
  if (!pos.entryConfirmed) {
    const r = await manageUnconfirmedEntry(pos, now);
    if (r === 'dead') { closeManual(pos, 'entry order rejected/cancelled/expired'); return; }
    if (r !== 'filled') return;
  }
  // Entry confirmed: make sure IB data is flowing for this contract.
  if (!feed.quote(pos.occ)) { feed.subscribe(pos.occ, contractFor(pos)); pos.subscribedAt = Date.now(); saveState(); }
  const q = feed.quote(pos.occ);
  if (q) pos.dataType = q.dataType;

  // Data-health alarms (throttled): bad/unknown type, long disconnect, or
  // connected-but-no-ticks (entitlement/contract failure is otherwise silent).
  const tickAgeMs = pos.lastBidAt ? Date.now() - pos.lastBidAt : null;
  const noTicks = inTradingWindow(now) && (
    (tickAgeMs == null && pos.subscribedAt && Date.now() - pos.subscribedAt > 60000)
    || (tickAgeMs != null && tickAgeMs > 60000));
  // Connected but silent: the subscription was lost or refused. Ask again.
  if (noTicks && feed.connected && Date.now() - (pos.resubscribedAt || 0) > 60000) {
    pos.resubscribedAt = Date.now();
    record({ event: 'ib_resubscribe', occ: pos.occ, tickAgeMs });
    log('warn', `no option prices for ${pos.occ} in 60s — requesting them again`);
    feed.resubscribe(pos.occ);
  }
  const unhealthy = pos.dataType !== 1
    || (!feed.connected && feed.status().disconnectedForMs > 30000)
    || noTicks;
  checkProtection(pos, unhealthy, noTicks);
  if (unhealthy && Date.now() - lastUnhealthyRecord > 60000) {
    lastUnhealthyRecord = Date.now();
    record({ event: 'ib_data_unhealthy', occ: pos.occ, dataType: pos.dataType, ibConnected: feed.connected, disconnectedForMs: feed.status().disconnectedForMs, tickAgeMs, noTicks });
    log('error', `IB DATA UNHEALTHY ${pos.occ}: dataType=${pos.dataType} connected=${feed.connected} tickAgeMs=${tickAgeMs} — stop/trail blind, force-exit still armed`);
  }

  // Manual-exit detection: absent 3 checks (~15s apart), only after the
  // position was seen held and fill is >5 min old (feed lag guard).
  if (pos.lastPositionsCheckAt && Date.now() - pos.lastPositionsCheckAt < 15000) {
    if (!pos.exitInFlight) applyDecision(pos, pos.lastBid, now);
    checkUnderlying(pos);
    return;
  }
  pos.lastPositionsCheckAt = Date.now();
  try {
    if (await isHeld(pos)) { if (pos.absentCount) { pos.absentCount = 0; saveState(); } }
    else if (canManualClose(pos) && ++pos.absentCount >= 3) { closeManual(pos, 'position no longer held'); return; }
    else saveState();
  } catch (err) { log('warn', `Positions check failed ${pos.occ}: ${err.message}`); }

  // Force-exit / stale-data check on the poll loop (ticks handle the rest).
  if (!pos.exitInFlight) applyDecision(pos, pos.lastBid, now);
  checkUnderlying(pos);
}

// --- dashboard / status API ---
function eventSummary(e) {
  const o = e.occ || '';
  switch (e.event) {
    case 'live_entry': case 'shadow_entry': return `${e.event === 'live_entry' ? 'Live' : 'Shadow'} entry ${o} @ ask $${e.entry}`;
    case 'live_entry_placed': return `Entry order placed ${o} limit $${e.limit}`;
    case 'live_entry_filled': return `Entry filled ${o} @ $${e.fillPrice}`;
    case 'live_entry_failed': return `Entry FAILED ${o}: ${e.error || ''}`;
    case 'skip': return `Skip ${o}: ${e.reason}`;
    case 'live_trail_armed': return `Trail armed ${o} bid $${e.bid} (fill $${e.fillPrice})`;
    case 'live_exit_trigger': return `Exit triggered ${o} (${e.reason}) bid $${e.bid} peak $${e.peakBid}`;
    case 'live_exit_placed': return `Exit MARKET order placed ${o} (${e.reason}) attempt ${e.attempt}`;
    case 'live_exit_replace': return `Exit replace ${o} (legacy)`;
    case 'live_exit_resting': return `Market exit resting unfilled ${o} (${Math.round((e.ageMs||0)/1000)}s)`;
    case 'live_exit_order_dead': return `Exit order dead ${o}: ${e.status}`;
    case 'live_exit_duplicate_blocked': return `Duplicate exit BLOCKED ${o} (${e.reason}) — no second sell`;
    case 'live_exit_stale_retry': return `Stale exit state retry ${o}`;
    case 'live_exit_place_failed': return `Exit place FAILED ${o}: ${e.error || ''}`;
    case 'live_exit': case 'shadow_exit': return `Exit filled ${o} @ $${e.exitPrice} (${e.reason}) P&L $${e.pnl}`;
    case 'underlying_exit': return `${e.reason === 'vwap-break' ? 'VWAP break' : 'Underlying stop'} ${o}: ETF ${e.spot} (entry ${e.entrySpot})`;
    case 'underlying_blind': return `Underlying exit inactive ${o}: ${e.reason}`;
    case 'manual_exit_detected': return `Manual exit detected ${o} (${e.reason})`;
    case 'ib_data_unhealthy': return `IB data unhealthy ${o} ${e.reason || ('dataType=' + e.dataType)}`;
    case 'ib_resubscribe': return `No prices for ${o} in 60s, requested again`;
    case 'ib_error': return `IB error ${e.code} ${o}: ${e.message || ''}`;
    case 'kill_switch_detected': return 'Kill switch detected';
    default: return `${e.event} ${o}`.trim();
  }
}
function recentEvents(n) {
  try {
    // Tail-read only the last 64KB (dashboard polls every 2s; the log
    // grows unbounded and must not steal CPU from exit polling).
    const fd = fs.openSync(TRADES_FILE, 'r');
    let text, truncated = false;
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 65536);
      truncated = size > len;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
    const lines = tailEventLines(text, n, truncated);
    return lines.reverse().map(l => {
      try { const e = JSON.parse(l); return { at: e.at, event: e.event, occ: e.occ || null, summary: eventSummary(e) }; }
      catch (_) { return null; }
    }).filter(Boolean);
  } catch (_) { return []; }
}
function apiStatus() {
  const today = dayStats(dayKey(new Date()));
  const subs = feed ? feed.status().subscriptions : [];
  const lastTick = subs.reduce((m, x) => Math.max(m, x.lastBidAt || 0), 0);
  return {
    mode: live.liveEnabled() ? 'live' : 'shadow',
    entryOnly: live.ENTRY_ONLY,
    killSwitch: killSwitchOn(),
    authorAllowlistMissing: live.authorAllowlistMissing(),
    alertsEnabled,
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
    startedAt: new Date(STARTED_AT).toISOString(),
    lastSignalAt: state.lastSignalAt,
    ib: feed ? feed.status() : { ibConnected: false, subscriptions: [], note: 'feed not started (entry-only or no live positions yet)' },
    ibLastTickAgeMs: lastTick ? Date.now() - lastTick : null,
    rules: {
      tickers: TICKERS, maxOpen: MAX_OPEN, maxPremiumUsd: live.MAX_PREMIUM_USD,
      stopPct: EXIT_CFG.stopPct, trailArmPct: EXIT_CFG.trailArmPct,
      trailGivebackPct: EXIT_CFG.trailGivebackPct,
      trailGivebackGainPct: EXIT_CFG.trailGivebackGainPct,
      extraExits: extraRules() || null,
      forceExitEt: hhmm(forceExitFor(dayKey(new Date()))),
      tradingWindow: `Mon-Fri 09:30-${formatEt(entryCutoff(dayKey(new Date())))} ET`, inWindow: inEntryWindow(new Date()),
    },
    today: { taken: today.taken, skipped: today.skipped, wins: today.wins, losses: today.losses, pnl: today.pnl || 0 },
    open: state.open.map(p => {
      const basis = p.fillPrice != null ? p.fillPrice : p.entry;
      return {
        ...p,
        pctVsFill: p.lastBid != null && basis ? (p.lastBid - basis) / basis : null,
        stopLevel: basis ? round2(basis * (1 - EXIT_CFG.stopPct)) : null,
        trailExitLevel: p.trailArmed && p.peakBid != null && basis
          ? round2(p.peakBid - trailGiveback(basis, p.peakBid, EXIT_CFG.trailGivebackPct, EXIT_CFG.trailGivebackGainPct)) : null,
      };
    }),
    recorder: recorder ? recorder.status(dayKey(new Date())) : null,
    recentEvents: recentEvents(30),
    days: state.days,
  };
}

// --- HTTP ---
function secretOk(req) {
  // Fail closed: without SIGNAL_SECRET configured, signal ingestion and
  // live-check are refused (dashboard/health stay behind forward-auth).
  if (!SIGNAL_SECRET) return false;
  const given = String(req.headers['x-executor-secret'] || '');
  const a = Buffer.from(given), b = Buffer.from(SIGNAL_SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const server = http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(DASHBOARD_HTML);
  }
  if (req.method === 'GET' && req.url === '/api/status') return send(200, apiStatus());
  if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, mode: live.liveEnabled() ? 'live' : 'shadow', entryOnly: live.ENTRY_ONLY, open: state.open.length, ibConnected: feed ? feed.connected : null });
  if (req.method === 'GET' && req.url === '/status') return send(200, {
    mode: live.liveEnabled() ? 'live' : 'shadow',
    entryOnly: live.ENTRY_ONLY,
    exitCfg: { ...EXIT_CFG, forceExitEt: hhmm(forceExitFor(dayKey(new Date()))) },
    ib: feed ? feed.status() : { ibConnected: false, note: 'feed not started (entry-only or no live positions yet)' },
    open: state.open.map(p => ({
      ...p,
      ibQuote: feed && feed.quote(p.occ) ? { bid: feed.quote(p.occ).bid, ask: feed.quote(p.occ).ask, dataType: feed.quote(p.occ).dataType, lastBidAt: feed.quote(p.occ).lastBidAt } : null,
    })),
    days: state.days,
  });
  if (req.method === 'POST' && req.url === '/signal') {
    if (!secretOk(req)) { log('warn', 'rejected /signal without valid secret'); return send(401, { error: 'unauthorized' }); }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      try {
        const msg = JSON.parse(body);
        const result = await handleSignal(msg);
        send(200, result);
        pollExits().catch(() => {});
      } catch (e) { send(400, { error: e.message }); }
    });
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/live-check')) {
    if (!secretOk(req)) return send(401, { error: 'unauthorized' });
    // Read-only verification: list accounts + option impact simulation.
    // Never places an order. Internal network only.
    (async () => {
      try {
        const accounts = await live.listAccounts();
        const u = new URL(req.url, 'http://x');
        const occ = u.searchParams.get('occ');
        const price = parseFloat(u.searchParams.get('price') || '1.00');
        let impact = null;
        let quote = null;
        if (occ) {
          try { impact = await live.impact(occ, 'BUY_TO_OPEN', price); }
          catch (e) { impact = { unsupported: e.responseBody?.detail || String(e.message).slice(0, 120) }; }
          try { quote = await live.quote(occ); }
          catch (e) { quote = { error: e.responseBody?.detail || String(e.message).slice(0, 120) }; }
        }
        send(200, { liveEnabled: live.liveEnabled(), accounts, impact, quote });
      } catch (e) { send(500, { error: String(e.message || e).slice(0, 200), detail: e.responseBody || e.response?.data || null }); }
    })();
    return;
  }
  send(404, { error: 'not found' });
});

server.listen(PORT, () => {
  log('info', `Signal executor (${live.liveEnabled() ? 'LIVE' : 'SHADOW'}) listening on :${PORT}, tickers=${TICKERS.join(',')} maxOpen=${MAX_OPEN} entryOnly=${live.ENTRY_ONLY}`);
  alert(`Executor started: mode ${live.liveEnabled() ? 'LIVE' : 'SHADOW'}, ${live.ENTRY_ONLY ? 'entry-only (manual exits)' : `live exits: stop -${EXIT_CFG.stopPct*100}%, trail arm +${EXIT_CFG.trailArmPct*100}% / ${EXIT_CFG.trailGivebackPct*100}pp giveback${extraRules() ? `, or ${extraRules()}` : ''}, force-exit ${hhmm(forceExitFor(dayKey(new Date())))} ET`}, tickers ${TICKERS.join(',')}, max open ${MAX_OPEN}, kill switch ${killSwitchOn() ? 'ON' : 'off'}.${process.env.DASHBOARD_URL ? ` Dashboard: ${process.env.DASHBOARD_URL}` : ''}`);
  // Bid-path recorder runs regardless of entry mode (passive research).
  try {
    ensureRecorder();
    const today = dayKey(new Date());
    if (inTradingWindow(new Date()) && etMinutes(new Date()) < forceExitFor(today) + 5) {
      const idxFile = path.join(DATA_DIR, `signals-${today}.jsonl`);
      let restored = 0;
      if (fs.existsSync(idxFile)) {
        for (const line of fs.readFileSync(idxFile, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try { const m = JSON.parse(line); recorder.restore(m); restored++; } catch (_) {}
        }
      }
      if (restored) log('info', `recorder restored ${restored} signal(s) from today's index`);
    }
  } catch (e) { log('warn', `recorder boot: ${e.message}`); }
  {
    if (!live.ENTRY_ONLY) log('info', `Live exit rules: stop -${EXIT_CFG.stopPct * 100}% of fill; trail arms +${EXIT_CFG.trailArmPct * 100}%, exits on ${EXIT_CFG.trailGivebackPct * 100}pp-of-fill giveback from peak bid; ${extraRules() ? `also exits when ${extraRules()}; ` : ''}force-exit ${hhmm(forceExitFor(dayKey(new Date())))} ET; no hard TP`);
    ensureFeed();
    // Restart safety / boot reconciliation (adversarial review #1/#2):
    // reserved or placed-unknown entries are un-reserved and reconciled
    // via holdings/recent orders by the poll loop (adopt if held, clear
    // only if definitely no order, watch+alert if ambiguous) — never
    // left reserved forever, never silently dropped. Exit-in-flight
    // positions reconcile before any re-place.
    for (const pos of [...state.open]) {
      if (pos.mode !== 'live') { if (pos.reserved) { pos.reserved = false; saveState(); } continue; }
      if (pos.reserved) {
        pos.reserved = false;
        if (!pos.entryPlacedAt) pos.entryPlacedAt = pos.entryTime;
        if (!pos.entryOrderId && !pos.entryConfirmed) pos.entryPlacedUnknown = true;
        saveState();
        record({ event: 'boot_reconcile_reserved', occ: pos.occ, entryOrderId: pos.entryOrderId, entryConfirmed: pos.entryConfirmed });
        log('warn', `restored reserved ${pos.occ} — un-reserved, reconciling via holdings/orders`);
        alert(`Executor boot: restored in-flight entry ${pos.occ} — reconciling via holdings/orders, exits will arm if held`);
      }
      if (!live.ENTRY_ONLY && pos.entryConfirmed && !pos.exitInFlight) { feed.subscribe(pos.occ, contractFor(pos)); pos.subscribedAt = Date.now(); }
      if (pos.exitInFlight) {
        // Rebuild the per-OCC exit claim; a duplicate restored position
        // for the same contract loses and can never place a second sell.
        if (!claimExit(pos)) {
          log('error', `restored DUPLICATE exit-in-flight position ${pos.occ} — exit claim held by another position object, this copy will not place sells`);
          alert(`Executor boot WARNING: duplicate exit-in-flight position restored for ${pos.occ} — only one copy may place exit sells`);
        }
        // Legacy state (pre-Dec 22 fix) could persist exit-in-flight
        // with no order id, no unknown flag and no placed-at. Stamp it
        // now so the stale-retry path can resolve it after 5m instead
        // of watching forever; manageExitOrder will not re-place sooner.
        if (!pos.exitOrderId && !pos.exitPlacedUnknown && !pos.exitPlacedAt) {
          pos.exitPlacedAt = new Date().toISOString();
          saveState();
          log('warn', `restored legacy exit state ${pos.occ} (no order id/unknown/placed-at) — stamped, watching before any retry`);
        }
        log('warn', `restored ${pos.occ} with exit in flight (order ${pos.exitOrderId}, unknown=${!!pos.exitPlacedUnknown}) — reconcile before any new order`);
      }
      if (!pos.entryConfirmed && pos.entryOrderId && pos.entryPlacedAt && Date.now() - new Date(pos.entryPlacedAt) < 30000) startFastFillPoll(pos);
      pollLivePosition(pos).catch(e => log('warn', `boot reconcile poll ${pos.occ}: ${e.message}`));
    }
  }
});
if (live.authorAllowlistMissing()) {
  log('error', 'LIVE_TRADING=1 but SIGNAL_AUTHOR_ALLOWLIST is blank: live entries refused, new signals are simulated only (open live positions still managed)');
  alert('Executor WARNING: LIVE_TRADING=1 but SIGNAL_AUTHOR_ALLOWLIST is blank — live entries refused, new signals are simulated only. Open live positions are still managed.');
}
if (UNDERLYING_STOP.error) { log('error', UNDERLYING_STOP.error); alert(`Executor WARNING: ${UNDERLYING_STOP.error}`); }
if (!SIGNAL_SECRET) log('error', 'SIGNAL_SECRET not set: /signal and /live-check will reject all requests');
process.on('unhandledRejection', (e) => {
  log('error', `unhandledRejection: ${e && e.message || e}`);
  alert(`Executor unhandledRejection: ${String(e && e.message || e).slice(0, 200)}`, 'unhandled', 300000);
});
setInterval(() => pollExits().catch(e => log('warn', `poll: ${e.message}`)), 5000);
pollExits().catch(() => {});
