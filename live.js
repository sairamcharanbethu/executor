'use strict';
/*
 * Live order placement via SnapTrade Personal API key (Dec 18, 2026).
 * Gated: LIVE_TRADING=1 AND SNAPTRADE_CLIENT_ID / SNAPTRADE_CONSUMER_KEY /
 * SNAPTRADE_ACCOUNT_ID present AND SIGNAL_AUTHOR_ALLOWLIST non-blank AND no
 * KILL file in DATA_DIR. Otherwise the executor stays in shadow mode. Keys live only in the host .env; never log
 * them. 1 contract, limit orders only, premium cap, kill switch.
 */
const fs = require('fs');
const path = require('path');
const { parseAllowlist } = require('./guards');

const DATA_DIR = process.env.DATA_DIR || '/app/data';
const MAX_PREMIUM_USD = parseFloat(process.env.MAX_PREMIUM_USD || '350');
const SLIPPAGE = parseFloat(process.env.SLIPPAGE || '0.03');

// Live trading was requested but no approved signal author is configured:
// any author could trigger a real order, so new entries stay simulated.
// Gates entries only. Open live positions keep their exits, which is why
// this does not stop the process at boot.
function authorAllowlistMissing() {
  return process.env.LIVE_TRADING === '1'
    && parseAllowlist(process.env.SIGNAL_AUTHOR_ALLOWLIST).length === 0;
}

function liveEnabled() {
  return process.env.LIVE_TRADING === '1'
    && !authorAllowlistMissing()
    && !!process.env.SNAPTRADE_CLIENT_ID
    && !!process.env.SNAPTRADE_CONSUMER_KEY
    && !!process.env.SNAPTRADE_ACCOUNT_ID
    && !fs.existsSync(path.join(DATA_DIR, 'KILL'));
}

let client = null;
function snaptrade() {
  if (client) return client;
  const { Snaptrade, SnaptradeAuth } = require('snaptrade-typescript-sdk');
  // HTTP keep-alive (Dec 20, 2026): SDK is axios-based and accepts
  // baseOptions (AxiosRequestConfig) in ConfigurationParameters, so a
  // keep-alive https Agent reuses TLS connections across API calls
  // instead of paying a handshake per order/status/positions call.
  const https = require('https');
  const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 4 });
  client = new Snaptrade({
    auth: SnaptradeAuth.personalApiKey({
      clientId: process.env.SNAPTRADE_CLIENT_ID,
      consumerKey: process.env.SNAPTRADE_CONSUMER_KEY,
    }),
    baseOptions: { httpsAgent: agent, timeout: 15000 },
  });
  return client;
}

function occ21(ticker, date, cp, strike) {
  const yy = String(date.getFullYear()).slice(2);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${ticker.padEnd(6, ' ')}${yy}${mm}${dd}${cp === 'CALL' ? 'C' : 'P'}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

function orderForm(symbol21, action, limitPrice) {
  const legs = [{
    instrument: { symbol: symbol21, instrument_type: 'OPTION' },
    action,
    units: 1,
  }];
  // Market order (exits, Sai Dec 20 2026): SDK MlegOrderTypeStrict includes
  // MARKET; limit_price/price_effect are only for LIMIT orders, omit both.
  if (limitPrice == null) return { order_type: 'MARKET', time_in_force: 'Day', legs };
  return {
    order_type: 'LIMIT',
    time_in_force: 'Day',
    limit_price: limitPrice.toFixed(2),
    price_effect: action === 'BUY_TO_OPEN' ? 'DEBIT' : 'CREDIT',
    legs,
  };
}

async function impact(symbol21, action, limitPrice) {
  const st = snaptrade();
  const res = await st.trading.getOptionImpact({
    accountId: process.env.SNAPTRADE_ACCOUNT_ID,
    ...orderForm(symbol21, action, limitPrice),
  });
  return res.data;
}

async function place(symbol21, action, limitPrice) {
  const st = snaptrade();
  const res = await st.trading.placeMlegOrder({
    accountId: process.env.SNAPTRADE_ACCOUNT_ID,
    ...orderForm(symbol21, action, limitPrice),
  });
  return res.data;
}

async function quote(symbol21) {
  const st = snaptrade();
  const res = await st.trading.getUserAccountOptionQuotes({
    accountId: process.env.SNAPTRADE_ACCOUNT_ID,
    symbol: symbol21,
  });
  const data = res.data;
  const q = Array.isArray(data) ? data[0] : data;
  if (!q) return null;
  return {
    bid: q.bid_price ?? q.bid ?? null,
    ask: q.ask_price ?? q.ask ?? null,
    last: q.last_price ?? q.synthetic_price ?? null,
    rawKeys: Object.keys(q),
  };
}

async function cancel(brokerageOrderId) {
  const st = snaptrade();
  const res = await st.trading.cancelOrder({
    accountId: process.env.SNAPTRADE_ACCOUNT_ID,
    brokerageOrderId,
  });
  return res.data;
}

// Actual execution price from an order-status response, or null.
// SDK type AccountOrderRecord: execution_price (string, per-share for
// options) at order level and per leg (legs[].execution_price).
function extractFillPrice(st) {
  if (!st || typeof st !== 'object') return null;
  const candidates = [
    st.execution_price, st.executionPrice, st.average_price, st.avg_price,
    st.filled_price, st.fill_price,
    st.legs && st.legs[0] && st.legs[0].execution_price,
    st.order && st.order.execution_price,
  ];
  for (const c of candidates) {
    const v = parseFloat(c);
    if (isFinite(v) && v > 0) return v;
  }
  return null;
}

async function orderStatus(brokerageOrderId) {
  const st = snaptrade();
  const res = await st.accountInformation.getAccountOrder({
    accountId: process.env.SNAPTRADE_ACCOUNT_ID,
    brokerageOrderId,
  });
  return res.data;
}

async function positions() {
  const st = snaptrade();
  const res = await st.accountInformation.getAllAccountPositions({
    accountId: process.env.SNAPTRADE_ACCOUNT_ID,
  });
  return res.data;
}

// Recent orders (last 24h) for boot/unknown-order reconciliation.
async function recentOrders() {
  const st = snaptrade();
  const res = await st.accountInformation.getUserAccountRecentOrders({
    accountId: process.env.SNAPTRADE_ACCOUNT_ID,
  });
  const data = res.data;
  if (Array.isArray(data)) return data;
  return (data && Array.isArray(data.orders)) ? data.orders : [];
}

async function listAccounts() {
  const st = snaptrade();
  const res = await st.accountInformation.listUserAccounts({});
  return (res.data || []).map(a => ({ id: a.id, name: a.name, number: a.number, institution: a.institution_name }));
}

module.exports = { liveEnabled, authorAllowlistMissing, occ21, orderForm, impact, place, quote, orderStatus, cancel, extractFillPrice, positions, recentOrders, listAccounts, MAX_PREMIUM_USD, SLIPPAGE, ENTRY_ONLY: process.env.ENTRY_ONLY === '1' };
