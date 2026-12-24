'use strict';
/*
 * IB Gateway market-data feed (read-only) for live exit triggers.
 * OPRA top-of-book via @stoqey/ib. NEVER places orders through IB —
 * order placement stays on SnapTrade (live.js).
 *
 * Env: IB_HOST (default host.docker.internal), IB_PORT (4001),
 *      IB_CLIENT_ID (71).
 *
 * Events:
 *  'bid'  (key, bid, ask)      tickPrice BID for a subscribed key
 *  'tick' (key, bid, ask)      tickPrice BID or ASK (bid-path recorder)
 *  'dataType' (key, type)      marketDataType for a subscribed key
 *  'connected' / 'disconnected'
 *  'ibError' (code, message, key|null)
 */
const { EventEmitter } = require('events');

const IB_HOST = process.env.IB_HOST || 'host.docker.internal';
const IB_PORT = parseInt(process.env.IB_PORT || '4001', 10);
const IB_CLIENT_ID = parseInt(process.env.IB_CLIENT_ID || '71', 10);

function log(level, msg) { console.log(`${new Date().toISOString()} [${level}] ibfeed: ${msg}`); }

// pos.day is 'YYYY-MM-DD' (Toronto) = 0DTE expiry date.
function contractFor(pos) {
  const { SecType } = require('@stoqey/ib');
  return {
    symbol: pos.ticker,
    secType: SecType.OPT,
    exchange: 'SMART',
    currency: 'USD',
    lastTradeDateOrContractMonth: String(pos.day).replace(/-/g, ''),
    strike: pos.strike,
    right: pos.cp === 'CALL' ? 'C' : 'P',
    multiplier: 100,
  };
}

class IBFeed extends EventEmitter {
  constructor() {
    super();
    this.ib = null;
    this.connected = false;
    this.disconnectedSince = Date.now();
    this.subs = new Map(); // key -> { reqId, contract, bid, ask, dataType, lastBidAt }
    this.reqToKey = new Map();
    this.nextReqId = 1000;
    this.reconnectTimer = null;
    this.backoffMs = 2000;
    this.stopped = false;
  }

  start() {
    if (this.ib) return;
    const { IBApi, EventName } = require('@stoqey/ib');
    const ib = new IBApi({ host: IB_HOST, port: IB_PORT, clientId: IB_CLIENT_ID });
    this.ib = ib;
    ib.on(EventName.connected, () => {
      this.connected = true;
      this.disconnectedSince = null;
      this.backoffMs = 2000;
      log('info', `connected to IB Gateway ${IB_HOST}:${IB_PORT} clientId=${IB_CLIENT_ID}`);
      this.emit('connected');
      for (const [key, sub] of this.subs) this._request(key, sub);
    });
    ib.on(EventName.disconnected, () => {
      if (this.connected) log('warn', 'disconnected from IB Gateway');
      this.connected = false;
      // Reset quote state: a stale dataType=1/bid from the dead
      // connection must never trigger exits after reconnect (delayed
      // data after Sunday re-login would otherwise look live).
      for (const sub of this.subs.values()) {
        sub.requested = false; sub.dataType = null; sub.bid = null; sub.ask = null; sub.lastBidAt = null;
      }
      if (!this.disconnectedSince) this.disconnectedSince = Date.now();
      this.emit('disconnected');
      this._scheduleReconnect();
    });
    ib.on(EventName.error, (err, code, reqId) => {
      const key = this.reqToKey.get(reqId) || null;
      // 2104/2106/2158 = data-farm OK notices; 2103/2105/2157 = farm broken.
      if ([2104, 2106, 2158].includes(code)) { log('info', `farm ok (${code}) ${err.message}`); return; }
      log('warn', `error code=${code} reqId=${reqId} key=${key}: ${err.message}`);
      this.emit('ibError', code, err.message, key);
    });
    ib.on(EventName.tickPrice, (reqId, field, value) => {
      const key = this.reqToKey.get(reqId);
      if (!key) return;
      const sub = this.subs.get(key);
      if (!sub) return;
      if (field === 1) { // BID
        sub.bid = value > 0 ? value : null;
        if (value > 0) sub.lastBidAt = Date.now();
        this.emit('bid', key, sub.bid, sub.ask);
        this.emit('tick', key, sub.bid, sub.ask);
      } else if (field === 2) { // ASK
        sub.ask = value > 0 ? value : null;
        this.emit('tick', key, sub.bid, sub.ask);
      }
    });
    ib.on(EventName.marketDataType, (reqId, type) => {
      const key = this.reqToKey.get(reqId);
      if (!key) return;
      const sub = this.subs.get(key);
      if (sub) sub.dataType = type;
      log('info', `marketDataType=${type} for ${key}`);
      this.emit('dataType', key, type);
    });
    try { ib.connect(); } catch (e) {
      log('warn', `connect failed: ${e.message}`);
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const wait = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.connected) return;
      log('info', 'reconnecting to IB Gateway');
      try { this.ib.disconnect(); } catch (_) {}
      try { this.ib.connect(); } catch (e) { log('warn', `reconnect failed: ${e.message}`); this._scheduleReconnect(); }
    }, wait);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  _request(key, sub) {
    if (!this.connected || sub.requested) return;
    sub.requested = true;
    sub.dataType = null; // require a fresh marketDataType event on this connection
    try {
      this.ib.reqMktData(sub.reqId, sub.contract, '', false, false);
      log('info', `subscribed ${key} reqId=${sub.reqId}`);
    } catch (e) { sub.requested = false; log('warn', `reqMktData ${key} failed: ${e.message}`); }
  }

  subscribe(key, contract) {
    if (this.subs.has(key)) return this.subs.get(key);
    const sub = { reqId: this.nextReqId++, contract, bid: null, ask: null, dataType: null, lastBidAt: null };
    this.subs.set(key, sub);
    this.reqToKey.set(sub.reqId, key);
    this._request(key, sub);
    return sub;
  }

  unsubscribe(key) {
    const sub = this.subs.get(key);
    if (!sub) return;
    if (this.connected) { try { this.ib.cancelMktData(sub.reqId); } catch (_) {} }
    this.subs.delete(key);
    this.reqToKey.delete(sub.reqId);
  }

  quote(key) { return this.subs.get(key) || null; }

  status() {
    return {
      ibConnected: this.connected,
      ibHost: IB_HOST, ibPort: IB_PORT,
      disconnectedForMs: this.connected ? 0 : Date.now() - (this.disconnectedSince || Date.now()),
      subscriptions: [...this.subs.entries()].map(([key, s]) => ({
        key, bid: s.bid, ask: s.ask, dataType: s.dataType, lastBidAt: s.lastBidAt,
      })),
    };
  }
}

module.exports = { IBFeed, contractFor, IB_HOST, IB_PORT, IB_CLIENT_ID };
