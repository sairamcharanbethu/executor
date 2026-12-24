'use strict';
/*
 * Pure safety helpers for the signal executor (Dec 20, 2026 review fixes).
 * No I/O. Unit-tested in test-exit.js.
 */

// Canonical OCC option symbol from any plausible broker variant:
//   SPY261221C00730000 / SPY   261221C00730000 / SPY 261221C00730000
//   SPY-261221-C-00730000 / SPY261221C730 / SPY261221C730.5
// Returns e.g. SPY261221C00730000, or null if not an OCC-like symbol.
function canonicalOcc(symbol) {
  if (symbol == null) return null;
  const s = String(symbol).toUpperCase().replace(/[\s\-_/]/g, '');
  const m = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/.exec(s);
  if (m) return `${m[1]}${m[2]}${m[3]}${m[4]}`;
  const m2 = /^([A-Z]{1,6})(\d{6})([CP])(\d+(?:\.\d+)?)$/.exec(s);
  if (m2) {
    const strikeMilli = Math.round(parseFloat(m2[4]) * 1000);
    if (strikeMilli > 0) return `${m2[1]}${m2[2]}${m2[3]}${String(strikeMilli).padStart(8, '0')}`;
  }
  return null;
}

// Is `occ` (canonical, unpadded) held in a SnapTrade positions payload?
// Real payload (verified Dec 20, 2026, stock rows): { results: [
//   { instrument: { kind, symbol, raw_symbol, description, ... },
//     units, price, cost_basis, currency } ], data_freshness }
// No option position existed in any account to verify the option symbol
// format, so symbol/raw_symbol are canonicalized (padded, unpadded, and
// space-separated variants all match). Requires units >= 1.
// Falls back to a space-stripped substring search only when rows carry no
// instrument structure at all (unknown shape); structured rows that don't
// match are a definite "not held" (no description false-positives).
function positionHeld(payload, occ) {
  const target = canonicalOcc(occ) || String(occ || '').toUpperCase().replace(/\s/g, '');
  const rows = Array.isArray(payload) ? payload
    : (payload && Array.isArray(payload.results) ? payload.results : null);
  if (!rows) {
    return JSON.stringify(payload || '').toUpperCase().replace(/\s/g, '').includes(target);
  }
  let structured = false;
  for (const row of rows) {
    const ins = row && row.instrument;
    if (!ins || typeof ins !== 'object') continue;
    structured = true;
    const units = parseFloat(row.units != null ? row.units : row.quantity);
    if (!(units >= 1)) continue;
    for (const f of [ins.symbol, ins.raw_symbol]) {
      if (canonicalOcc(f) === target) return true;
    }
  }
  if (structured || rows.length === 0) return false;
  return JSON.stringify(rows).toUpperCase().replace(/\s/g, '').includes(target);
}

// Sanity-guard a broker execution_price. Wealthsimple may return total
// dollars instead of per-share (unproven live): a $2.00 fill reported as
// 200 would put stop/trail 100x away. If fill is implausibly large vs the
// reference prices, try fill/100; if that is still implausible, fall back.
// Returns { price, adjusted: null | 'divided100' | 'fallback' | 'missing' }.
function guardFillPrice(fill, refs) {
  const { limit, ask, fallback } = refs || {};
  const v = parseFloat(fill);
  if (!isFinite(v) || v <= 0) return { price: fallback, adjusted: 'missing' };
  const tooBig = (limit > 0 && v > limit * 2) || (ask > 0 && v > ask * 20);
  if (!tooBig) return { price: v, adjusted: null };
  const divided = v / 100;
  const dividedOk = divided > 0
    && !(limit > 0 && divided > limit * 2)
    && !(ask > 0 && divided > ask * 20);
  if (dividedOk) return { price: Math.round(divided * 10000) / 10000, adjusted: 'divided100' };
  return { price: fallback, adjusted: 'fallback' };
}

function isStaleSignal(signalTime, now, maxAgeMs) {
  const age = now.getTime() - signalTime.getTime();
  // Future-dated signals are stale too (replay/forgery/clock skew):
  // allow only 5s of clock skew.
  return !(age <= (maxAgeMs || 120000)) || age < -5000;
}

// Non-reentrant async mutex: runExclusive returns { ran:false } instead of
// queueing when busy (the next poll tick retries). Prevents overlapping
// pollExits() runs from double-placing exit orders.
function createMutex() {
  let busy = false;
  return {
    get busy() { return busy; },
    async runExclusive(fn) {
      if (busy) return { ran: false, value: undefined };
      busy = true;
      try { return { ran: true, value: await fn() }; }
      finally { busy = false; }
    },
  };
}

// Bounded FIFO set for message-id dedupe (persisted as an array in state).
function rememberId(list, id, cap) {
  if (id == null) return list;
  const key = String(id);
  if (!list.includes(key)) list.push(key);
  const max = cap || 500;
  while (list.length > max) list.shift();
  return list;
}

// Signal author allowlist (H2, Dec 20 2026): only the SAM bot may trade.
// Empty allowlist = not configured (caller decides log-only vs enforce).
function parseAllowlist(envVal) {
  return String(envVal || '').split(',').map(x => x.trim()).filter(Boolean);
}
function authorAllowed(author, allowlist) {
  if (!allowlist || allowlist.length === 0) return null; // unconfigured
  return allowlist.includes(String(author || '').trim());
}


// --- Latency helpers (Dec 20, 2026) ---

// Signal grammar with tightened numerics (\d+(?:\.\d+)? instead of
// [\d.]+): kills the crafted digit-run ReDoS measured in the security
// review and stops "1.2.3" parsing as 1.2.
// TP percentage is captured, not hardcoded: SAM switched +60% -> +50% on
// Dec 21, 2026 and the old literal silently dropped every signal that day.
const SIGNAL_RE = /(LONG|SHORT)\s+(\w+)\s+→\s+(CALL|PUT)\s+(\d+(?:\.\d+)?)(?![\d.]).*?entry mid \$(\d+(?:\.\d+)?)(?![\d.]) \(bid (\d+(?:\.\d+)?)(?![\d.]) \/ ask (\d+(?:\.\d+)?)(?![\d.])\).*?TP ref \+(\d+(?:\.\d+)?)(?![\d.])% -> \$(\d+(?:\.\d+)?)(?![\d.])/s;
const MAX_SIGNAL_CONTENT = 4096;
function parseSignal(content) {
  if (typeof content !== 'string' || content.length > MAX_SIGNAL_CONTENT) return null;
  return SIGNAL_RE.exec(content);
}
// A message carrying the signal skeleton that parseSignal rejects is a
// format change until proven otherwise — caller must log/alert, never
// swallow it the way the +50% signals were swallowed on Dec 21, 2026.
function looksLikeSignal(content) {
  if (typeof content !== 'string' || content.length > MAX_SIGNAL_CONTENT) return false;
  return /\b(LONG|SHORT)\b/.test(content) && content.includes('entry mid') && content.includes('TP ref');
}

// Last n non-empty lines of a (possibly tail-truncated) JSONL text.
// If truncated is true the first line is partial and is dropped.
function tailEventLines(text, n, truncated) {
  let lines = String(text || '').split('\n');
  if (truncated && lines.length) lines = lines.slice(1);
  return lines.filter(l => l.trim()).slice(-n);
}

// Fast fill-confirmation scheduling: poll every ~500ms for the first 30s
// after entry placement, back off on API errors, stop entirely on
// rate-limit (429) or window expiry (normal 5s poll takes over).
// Returns delay ms before next fast poll, or null to stop.
function fastPollDelay(opts) {
  const { elapsedMs, errorStreak, rateLimited } = opts || {};
  if (rateLimited) return null;
  if (!(elapsedMs < 30000)) return null;
  if (errorStreak > 0) return Math.min(5000, 500 * 2 ** errorStreak);
  return 500;
}
function isRateLimitError(err) {
  if (!err) return false;
  const status = err.response && err.response.status != null ? err.response.status : err.status;
  if (status === 429) return true;
  return /\b429\b|rate.?limit|too many requests/i.test(String(err.message || ''));
}


// --- Adversarial-review fixes (Dec 20, 2026) ---

// Exact order-status classification. SnapTrade SDK 13.5.0 enum
// (AccountOrderRecordStatus): NONE PENDING ACCEPTED FAILED REJECTED
// CANCELED PARTIAL_CANCELED CANCEL_PENDING EXECUTED PARTIAL
// REPLACE_PENDING REPLACED STOPPED SUSPENDED EXPIRED QUEUED TRIGGERED
// ACTIVATED PENDING_RISK_REVIEW CONTINGENT_ORDER; V2 adds
// PARTIALLY_EXECUTED. NEVER substring-match: NOT_FILLED / UNFILLED /
// CANCEL_REQUESTED / a payload containing filled_units:0 must not read
// as filled/dead. Unknown/missing = 'unknown' (caller treats as working
// + alerts; fail-safe, never closes a position on it).
const STATUS_FILLED = new Set(['EXECUTED', 'FILLED']);
const STATUS_PARTIAL = new Set(['PARTIAL', 'PARTIALLY_FILLED', 'PARTIALLY_EXECUTED', 'PARTIAL_CANCELED', 'PARTIALLY_CANCELED']);
const STATUS_DEAD = new Set(['REJECTED', 'CANCELED', 'CANCELLED', 'EXPIRED', 'FAILED']);
const STATUS_WORKING = new Set(['PENDING', 'ACCEPTED', 'QUEUED', 'TRIGGERED', 'ACTIVATED',
  'CANCEL_PENDING', 'CANCEL_REQUESTED', 'PENDING_CANCEL', 'REPLACE_PENDING',
  'PENDING_RISK_REVIEW', 'CONTINGENT_ORDER', 'STOPPED', 'SUSPENDED',
  'OPEN', 'WORKING', 'NEW', 'SUBMITTED']);
function classifyOrderStatus(status) {
  if (status == null) return 'unknown';
  const s = String(status).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!s) return 'unknown';
  if (STATUS_FILLED.has(s)) return 'filled';
  if (STATUS_PARTIAL.has(s)) return 'partial';
  if (STATUS_DEAD.has(s)) return 'dead';
  if (STATUS_WORKING.has(s)) return 'working';
  return 'unknown'; // incl. NONE, REPLACED, NOT_FILLED, UNFILLED
}
function filledQty(order) {
  if (!order || typeof order !== 'object') return null;
  const v = parseFloat(order.filled_quantity != null ? order.filled_quantity
    : order.filled_units != null ? order.filled_units
    : order.filledQuantity);
  return isFinite(v) ? v : null;
}

// Exit execution_price guard: a fill ABOVE the last bid is a big winner,
// not evidence of total-dollars reporting. Only divide by 100 when the
// raw value is ~100x every plausible reference AND the divided value
// lands in a plausible band around them. Probe: entry 1.00, lastBid
// 1.30, exit 5.00 stays 5.00; exit 200 with lastBid 1.90 divides to 2.00.
function guardExitFillPrice(rawFill, refs) {
  const { lastBid, fill, entry } = refs || {};
  const fallback = lastBid > 0 ? lastBid : (entry > 0 ? entry : fill);
  const v = parseFloat(rawFill);
  if (!isFinite(v) || v <= 0) return { price: fallback, adjusted: 'missing' };
  const plausible = [lastBid, fill, entry].filter(x => x > 0);
  if (!plausible.length) return { price: v, adjusted: null };
  const maxRef = Math.max(...plausible);
  if (v <= maxRef * 20) return { price: v, adjusted: null };
  const divided = v / 100;
  if (divided > 0 && divided <= maxRef * 20 && divided >= Math.min(...plausible) * 0.02) {
    return { price: Math.round(divided * 10000) / 10000, adjusted: 'divided100' };
  }
  return { price: fallback, adjusted: 'fallback' };
}

// Signal sanity rails (deterministic; spread rail is NOT the shadow
// spread filter). Returns a reject reason or null.
const STRIKE_RAILS = { SPY: [300, 1200], IWM: [100, 500], QQQ: [200, 1500], SPX: [2000, 12000], SPXW: [2000, 12000] };
function signalSanity(sig) {
  const { dir, ticker, cp, strike, bid, ask } = sig || {};
  if (!(ask > 0)) return `insane ask $${ask}`;
  if (!(bid >= 0)) return `insane bid $${bid}`;
  if (bid > ask) return `crossed market bid $${bid} > ask $${ask}`;
  if (ask - bid > 0.5 * ask) return `spread $${(ask - bid).toFixed(2)} > 50% of ask $${ask}`;
  if (dir === 'LONG' && cp !== 'CALL') return `direction mismatch ${dir} ${cp}`;
  if (dir === 'SHORT' && cp !== 'PUT') return `direction mismatch ${dir} ${cp}`;
  const rails = STRIKE_RAILS[ticker];
  if (rails) {
    if (!(strike >= rails[0] && strike <= rails[1])) return `strike ${strike} outside ${ticker} sanity rails ${rails[0]}-${rails[1]}`;
  } else if (!(strike > 0 && strike <= 20000)) return `insane strike ${strike}`;
  return null;
}

// True when the quoted bid is already at/below the stop for a fill at the
// ask: the stop would fire on the first tick with no move in the option.
function spreadHitsStop({ bid, ask, stopPct }) {
  return bid <= ask * (1 - stopPct) + 1e-9;
}

// Drop orders already accounted for by a closed position. Without this, a
// same-day re-entry of a contract sees the earlier trade's filled sell and
// reconciliation watches forever instead of retrying a failed exit.
function excludeClosedOrders(orders, closedIds) {
  const closed = new Set((closedIds || []).map(String));
  return (orders || []).filter(o => o.id == null || !closed.has(String(o.id)));
}

// Does a SnapTrade order record reference this OCC contract?
function orderMatchesOcc(order, occ) {
  if (!order || typeof order !== 'object') return false;
  const target = canonicalOcc(occ);
  if (!target) return false;
  const cands = [
    order.option_symbol && order.option_symbol.ticker,
    order.universal_symbol && order.universal_symbol.symbol,
    order.symbol,
    ...(Array.isArray(order.legs) ? order.legs.map(l => l && l.instrument && (l.instrument.symbol || l.instrument.raw_symbol)) : []),
  ];
  return cands.some(c => canonicalOcc(c) === target);
}

// Boot/unknown entry reconciliation decision (pure).
// orders: matching recent orders [{cls, filledQty, id}] or null if lookup failed.
// -> 'adopt' (held: arm exits) | 'clear' (definitely no order/position)
//    | 'watch' (ambiguous: keep slot, keep checking, alert)
function bootEntryDecision(opts) {
  const { held, orders, lookupOk } = opts || {};
  if (held) return 'adopt';
  if (!lookupOk || !Array.isArray(orders)) return 'watch';
  if (orders.some(o => o.cls === 'working' || o.cls === 'partial' || o.cls === 'unknown')) return 'watch';
  if (orders.some(o => o.cls === 'filled')) return 'watch'; // filled but not held: sold/expired/lag — ambiguous
  return 'clear'; // no orders, or only dead ones, and not held
}

// Unknown-exit reconciliation decision (pure). Never re-place while an
// exit may be working; one re-place allowed only after grace with the
// contract still held and no working/executed sell order found.
// -> 'close-gone' | 'adopt-order' | 'replace' | 'watch'
function exitUnknownDecision(opts) {
  const { held, seenHeld, orders, lookupOk, ageMs, graceMs } = opts || {};
  const grace = graceMs != null ? graceMs : 60000;
  const list = Array.isArray(orders) ? orders : [];
  if (lookupOk && list.some(o => o.cls === 'working' || o.cls === 'partial' || o.cls === 'unknown')) return 'adopt-order';
  if (!held) {
    if (lookupOk && list.some(o => o.cls === 'filled')) return 'close-gone';
    if (seenHeld && ageMs >= grace) return 'close-gone';
    if (seenHeld && lookupOk) return 'close-gone';
    return 'watch'; // never seen held + no executed sell: feed lag possible
  }
  if (!lookupOk) return 'watch';
  if (list.some(o => o.cls === 'filled')) return 'watch'; // sell executed but still held: ambiguous
  if (ageMs >= grace) return 'replace';
  return 'watch';
}

// Per-OCC exit claim registry (Dec 22, 2026 duplicate-exit defense in
// depth). One position object owns the right to place exit sells for a
// contract; a duplicate position object for the same OCC (exitInFlight
// false on the copy) is blocked instead of double-selling. The owner is
// the position object itself (identity), so a cloned/restored copy does
// not inherit the claim. A claim whose owner is no longer open is stale
// and may be stolen (close paths release explicitly; this covers any
// missed release and same-day re-entry of the same contract).
// In-process only: it cannot stop a second executor process.
function createExitClaims() {
  const owners = new Map(); // occ -> owner object
  return {
    // Returns true if `owner` now holds (or already held) the claim.
    // ownerOpen(owner) reports whether the current owner is still an
    // open position; a closed owner\'s claim is stealable.
    claim(occ, owner, ownerOpen) {
      const cur = owners.get(occ);
      if (!cur || cur === owner) { owners.set(occ, owner); return true; }
      if (ownerOpen && !ownerOpen(cur)) { owners.set(occ, owner); return true; }
      return false;
    },
    release(occ, owner) {
      if (owners.get(occ) === owner) owners.delete(occ);
    },
    ownerOf(occ) { return owners.get(occ) || null; },
  };
}

// What manageExitOrder may do with an exit-in-flight position that has
// no known order id (pure; Dec 22, 2026 duplicate-exit fix).
// Root cause that day: triggerExit set exitInFlight synchronously but
// exitPlacedUnknown/exitPlacedAt only AFTER the pre-place holdings
// check await, so a 5s poll landing in that window saw "in flight, no
// order id, not unknown, no placed-at" and the legacy retry branch
// reset exitInFlight and re-triggered — two MARKET sells, one rejected
// for insufficient shares. That transient state must NEVER retry.
// -> 'status'            order id known: poll its status
//    'reconcile-unknown' placement may have reached the broker: reconcile
//    'retry'             exit order proven dead (exitRetryAuthorized set
//                        only by the dead-order branch) and backoff elapsed
//    'retry-stale'       legacy stuck state (no id, not unknown, no retry
//                        authorization) older than staleMs: placement
//                        cannot still be in flight (broker calls time
//                        out at 15s; unknown is set before any place),
//                        so one retry is safe
//    'watch'             anything else, incl. the Dec 22 transient state
//                        and dead-order backoff still running
function exitManageDecision(pos, nowMs, opts) {
  const { replaceSeconds, staleMs } = opts || {};
  if (!pos || pos.exitOrderId) return 'status';
  if (pos.exitPlacedUnknown) return 'reconcile-unknown';
  const placedMs = pos.exitPlacedAt ? new Date(pos.exitPlacedAt).getTime() : null;
  const ageMs = placedMs != null && isFinite(placedMs) ? nowMs - placedMs : null;
  if (pos.exitRetryAuthorized) {
    const delayMs = Math.max((replaceSeconds != null ? replaceSeconds : 15) * 1000, pos.exitRetryDelayMs || 0);
    return ageMs != null && ageMs >= delayMs ? 'retry' : 'watch';
  }
  if (ageMs != null && ageMs >= (staleMs != null ? staleMs : 300000)) return 'retry-stale';
  return 'watch';
}

// Run async fn over items concurrently, collecting settled results.
// Used so one position's slow broker call cannot delay another's exit.
async function runConcurrent(items, fn) {
  return Promise.allSettled((items || []).map((item, i) => fn(item, i)));
}

// Entry cutoff (Dec 24, 2026): new buys stop a set number of minutes
// before the forced sale, so a late fill is not sold almost immediately.
// Expressed as a lead time, not a clock time, so it follows FORCE_EXIT_ET.
const DEFAULT_ENTRY_CUTOFF_MINUTES = 20;
// Whole minutes 0-360; anything else falls back to the default so a typo
// can neither re-open late entries nor block the whole day.
function parseEntryCutoffMinutes(s) {
  const v = String(s == null ? '' : s).trim();
  if (!/^\d{1,3}$/.test(v)) return DEFAULT_ENTRY_CUTOFF_MINUTES;
  const n = parseInt(v, 10);
  return n <= 360 ? n : DEFAULT_ENTRY_CUTOFF_MINUTES;
}
// Minutes since ET midnight at/after which no new entry is allowed. Never
// later than the 16:00 close, even if the forced sale is set after it.
function entryCutoffEt(forceExitMinutes, cutoffMinutes) {
  return Math.min(forceExitMinutes - cutoffMinutes, 960);
}
function formatEt(mins) {
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

module.exports = { DEFAULT_ENTRY_CUTOFF_MINUTES, parseEntryCutoffMinutes, entryCutoffEt, formatEt, classifyOrderStatus, filledQty, guardExitFillPrice, signalSanity, spreadHitsStop, excludeClosedOrders, STRIKE_RAILS, orderMatchesOcc, bootEntryDecision, exitUnknownDecision, createExitClaims, exitManageDecision, runConcurrent, canonicalOcc, positionHeld, guardFillPrice, isStaleSignal, createMutex, rememberId, parseAllowlist, authorAllowed, SIGNAL_RE, MAX_SIGNAL_CONTENT, parseSignal, looksLikeSignal, tailEventLines, fastPollDelay, isRateLimitError };
