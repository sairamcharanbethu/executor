'use strict';
/*
 * Bid-path recorder (Dec 20, 2026, Sai-approved): passive research
 * recording of IB OPRA bid ticks for EVERY genuine SAM signal in the
 * trading window — taken and skipped (QQQ, SPX, duplicate, max-open,
 * risk-rule) — so exit parameters can be tuned nightly on real bid
 * paths (tune-exits.js) instead of recap peaks. IB historical bars for
 * expired 0DTE contracts vanish, so paths must be captured same-day.
 *
 * Safety: recording never trades, never throws into the trading path,
 * writes are buffered/async appends, subscriptions are capped and
 * recorder-only subscriptions are evictable; a contract shared with a
 * live position is never unsubscribed by the recorder.
 *
 * Storage (executor data volume, rotated by day):
 *   bidpaths-YYYY-MM-DD.jsonl  one line per recorded tick (throttled to
 *     max 1/sec/contract, only when bid/ask changed):
 *     {occ,ticker,cp,strike,day,signalTime,signalBid,signalAsk,t,bid,ask,dataType}
 *   signals-YYYY-MM-DD.jsonl   one line per signal with outcome:
 *     {messageId,occ,ticker,dir,cp,strike,day,signalTime,signalBid,
 *      signalAsk,mid,outcome,reason,recordedAt}
 */
const fs = require('fs');
const path = require('path');
const { forceExitMinutesFor } = require('./market-hours');

const DEFAULT_MAX_SUBS = 40;
const DEFAULT_THROTTLE_MS = 1000;
const MAX_BUFFER_LINES = 20000; // hard cap: drop (counted) rather than grow unbounded
const FLUSH_MS = 2000;

class BidPathRecorder {
  /*
   * opts: { dataDir, feed, contractFor, isProtected(occ)->bool,
   *         maxSubs, throttleMs, log(level,msg), nowFn }
   * feed: IBFeed-like { subscribe(key,contract), unsubscribe(key),
   *        quote(key), on('tick',...) } — tick wiring is done by caller
   *        via recorder.onTick so tests can drive it directly.
   */
  constructor(opts) {
    this.dataDir = opts.dataDir;
    this.feed = opts.feed || null;
    this.contractFor = opts.contractFor;
    this.isProtected = opts.isProtected || (() => false);
    this.maxSubs = opts.maxSubs || DEFAULT_MAX_SUBS;
    this.throttleMs = opts.throttleMs != null ? opts.throttleMs : DEFAULT_THROTTLE_MS;
    this.log = opts.log || (() => {});
    this.nowFn = opts.nowFn || (() => Date.now());
    this.records = new Map(); // `${day}|${occ}` -> record
    this.byOcc = new Map();   // occ -> record (occ encodes expiry day)
    this.buffer = [];         // {file, line}
    this.droppedLines = 0;
    this.ticksRecorded = 0;   // lines written (buffered) this process
    this.ticksSeen = 0;
    this.signalsNoted = 0;
    this.evicted = 0;
    this.flushTimer = null;
    this.dayCounts = {};      // day -> {ticks, signals}
  }

  _counts(day) {
    if (!this.dayCounts[day]) this.dayCounts[day] = { ticks: 0, signals: 0 };
    return this.dayCounts[day];
  }

  _enqueue(file, obj) {
    if (this.buffer.length >= MAX_BUFFER_LINES) { this.droppedLines++; return; }
    this.buffer.push({ file, line: JSON.stringify(obj) + '\n' });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, FLUSH_MS);
      if (this.flushTimer.unref) this.flushTimer.unref();
    }
  }

  // Async append grouped by file; errors logged, never thrown.
  flush() {
    if (!this.buffer.length) return;
    const batch = this.buffer;
    this.buffer = [];
    const byFile = new Map();
    for (const { file, line } of batch) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(line);
    }
    for (const [file, lines] of byFile) {
      fs.appendFile(path.join(this.dataDir, file), lines.join(''), (e) => {
        if (e) this.log('warn', `recorder append ${file} failed: ${e.message}`);
      });
    }
  }

  _activeSubs() {
    let n = 0;
    for (const r of this.records.values()) if (r.subscribed && !r.done) n++;
    return n;
  }

  _subscribe(rec) {
    if (!this.feed || rec.subscribed) return true;
    if (this._activeSubs() >= this.maxSubs) {
      // Evict oldest recorder-only subscription (never a protected /
      // live-position contract). Evicted record keeps its ticks so far.
      let victim = null;
      for (const r of this.records.values()) {
        if (r === rec || r.done || !r.subscribed) continue;
        if (this.isProtected(r.occ)) continue;
        if (!victim || r.firstSignalMs < victim.firstSignalMs) victim = r;
      }
      if (!victim) { rec.evicted = true; this.evicted++; return false; }
      victim.subscribed = false;
      victim.evicted = true;
      this.evicted++;
      try { this.feed.unsubscribe(victim.occ); } catch (_) {}
      this.log('warn', `recorder evicted ${victim.occ} (subscription cap ${this.maxSubs})`);
    }
    try {
      // SPX 0DTE trades as SPXW on IB; signal ticker stays SPX in records.
      const contract = this.contractFor({
        ticker: rec.ticker === 'SPX' ? 'SPXW' : rec.ticker,
        day: rec.day, strike: rec.strike, cp: rec.cp,
      });
      this.feed.subscribe(rec.occ, contract);
      rec.subscribed = true;
      rec.evicted = false;
      return true;
    } catch (e) {
      this.log('warn', `recorder subscribe ${rec.occ} failed: ${e.message}`);
      return false;
    }
  }

  /*
   * Note a genuine in-window signal. Dedupe by contract+day: one
   * recorder per occ per day, first signal metadata kept, later signal
   * times appended. Returns the record.
   * meta: {occ,ticker,dir,cp,strike,day,signalTime(ISO),signalBid,signalAsk}
   */
  noteSignal(meta) {
    const key = `${meta.day}|${meta.occ}`;
    this.signalsNoted++;
    this._counts(meta.day).signals++;
    let rec = this.records.get(key);
    if (rec) {
      rec.signalTimes.push(meta.signalTime);
      if (!rec.done && !rec.subscribed) this._subscribe(rec); // retry after eviction
      return rec;
    }
    rec = {
      key, occ: meta.occ, ticker: meta.ticker, dir: meta.dir, cp: meta.cp,
      strike: meta.strike, day: meta.day,
      signalTime: meta.signalTime, signalTimes: [meta.signalTime],
      firstSignalMs: new Date(meta.signalTime).getTime() || this.nowFn(),
      signalBid: meta.signalBid, signalAsk: meta.signalAsk,
      subscribed: false, done: false, evicted: false,
      lastWriteAt: 0, lastBid: null, lastAsk: null, ticks: 0,
    };
    this.records.set(key, rec);
    this.byOcc.set(rec.occ, rec);
    this._subscribe(rec);
    return rec;
  }

  // Restore a recorder from today's signal index after a restart
  // (no index line written, signal counts not double-incremented).
  restore(meta) {
    const key = `${meta.day}|${meta.occ}`;
    if (this.records.has(key)) return this.records.get(key);
    const rec = {
      key, occ: meta.occ, ticker: meta.ticker, dir: meta.dir, cp: meta.cp,
      strike: meta.strike, day: meta.day,
      signalTime: meta.signalTime, signalTimes: [meta.signalTime],
      firstSignalMs: new Date(meta.signalTime).getTime() || this.nowFn(),
      signalBid: meta.signalBid, signalAsk: meta.signalAsk,
      subscribed: false, done: false, evicted: false, restored: true,
      lastWriteAt: 0, lastBid: null, lastAsk: null, ticks: 0,
    };
    this.records.set(key, rec);
    this.byOcc.set(rec.occ, rec);
    this._subscribe(rec);
    return rec;
  }

  // Signal index line (outcome known). Never throws.
  indexSignal(meta, outcome, reason) {
    try {
      this._enqueue(`signals-${meta.day}.jsonl`, {
        messageId: meta.messageId != null ? String(meta.messageId) : null,
        occ: meta.occ, ticker: meta.ticker, dir: meta.dir, cp: meta.cp,
        strike: meta.strike, day: meta.day, signalTime: meta.signalTime,
        signalBid: meta.signalBid, signalAsk: meta.signalAsk,
        mid: meta.mid != null ? meta.mid : null,
        // Spread shadow filter (Dec 20, 2026): recorded, never gated live.
        spread: (meta.signalAsk != null && meta.signalBid != null)
          ? Math.round((meta.signalAsk - meta.signalBid) * 10000) / 10000 : null,
        spreadPctAsk: (meta.signalAsk > 0 && meta.signalBid != null)
          ? Math.round(((meta.signalAsk - meta.signalBid) / meta.signalAsk) * 10000) / 10000 : null,
        spreadPctMid: (meta.mid > 0 && meta.signalAsk != null && meta.signalBid != null)
          ? Math.round(((meta.signalAsk - meta.signalBid) / meta.mid) * 10000) / 10000 : null,
        outcome, reason: reason || null,
        recordedAt: new Date(this.nowFn()).toISOString(),
      });
    } catch (e) { this.log('warn', `recorder index failed: ${e.message}`); }
  }

  // Public buffered append (gamma logger shares the queue).
  enqueue(file, obj) { try { this._enqueue(file, obj); } catch (e) { this.log('warn', `recorder enqueue failed: ${e.message}`); } }

  // Tick handler: throttled to max 1/sec/contract, only on change.
  onTick(occ, bid, ask, dataType) {
    try {
      const rec = this.byOcc.get(occ);
      if (!rec || rec.done) return;
      this.ticksSeen++;
      const now = this.nowFn();
      const changed = bid !== rec.lastBid || ask !== rec.lastAsk;
      if (!changed) return;
      if (rec.lastWriteAt && now - rec.lastWriteAt < this.throttleMs) return;
      rec.lastWriteAt = now;
      rec.lastBid = bid;
      rec.lastAsk = ask;
      rec.ticks++;
      this.ticksRecorded++;
      this._counts(rec.day).ticks++;
      this._enqueue(`bidpaths-${rec.day}.jsonl`, {
        occ: rec.occ, ticker: rec.ticker, cp: rec.cp, strike: rec.strike,
        day: rec.day, signalTime: rec.signalTime,
        signalBid: rec.signalBid, signalAsk: rec.signalAsk,
        t: new Date(now).toISOString(), bid, ask: ask != null ? ask : null,
        dataType: dataType != null ? dataType : null,
      });
    } catch (e) { this.log('warn', `recorder tick failed: ${e.message}`); }
  }

  /*
   * End-of-day sweep: unsubscribe recorders at/after 15:55 ET
   * (force-exit 15:50 + 5 min tail; 12:55 on early closes) or on a later day. A contract
   * shared with a live position is left subscribed (executor's close
   * path releases it once no recorder needs it — see executor).
   * etMinutesOf(date)->minutes, dayKeyOf(date)->'YYYY-MM-DD'.
   */
  sweep(now, etMinutesOf, dayKeyOf) {
    const today = dayKeyOf(now);
    const mins = etMinutesOf(now);
    for (const rec of this.records.values()) {
      if (rec.done) continue;
      if (rec.day < today || (rec.day === today && mins >= forceExitMinutesFor(today, 955))) {
        rec.done = true;
        if (rec.subscribed && this.feed && !this.isProtected(rec.occ)) {
          try { this.feed.unsubscribe(rec.occ); } catch (_) {}
        }
        rec.subscribed = false;
      }
    }
    this.flush();
  }

  // True while a recorder still wants ticks for this contract.
  wantsTicks(occ) {
    const rec = this.byOcc.get(occ);
    return !!(rec && !rec.done);
  }

  status(today) {
    const counts = this.dayCounts[today] || { ticks: 0, signals: 0 };
    let active = 0;
    for (const r of this.records.values()) if (!r.done && r.subscribed) active++;
    return {
      activeContracts: active,
      trackedContracts: [...this.records.values()].filter(r => !r.done).length,
      ticksToday: counts.ticks,
      signalsToday: counts.signals,
      ticksRecorded: this.ticksRecorded,
      evicted: this.evicted,
      droppedLines: this.droppedLines,
      maxSubs: this.maxSubs,
    };
  }
}

module.exports = { BidPathRecorder, DEFAULT_MAX_SUBS, DEFAULT_THROTTLE_MS };
