'use strict';
/*
 * One-off IB connectivity check (read-only market data, no orders).
 * Usage: node ib-test.js [TICKER] [YYYY-MM-DD] [STRIKE] [CALL|PUT]
 * Defaults: SPY, next weekday, 730, CALL. Env IB_HOST/IB_PORT/IB_CLIENT_ID.
 * Prints connection, marketDataType, ticks seen; exits 0 if connected and
 * data type reported, 1 otherwise. Weekend: bid/ask empty is expected.
 */
const { IBFeed, contractFor } = require('./ibfeed');

const ticker = process.argv[2] || 'SPY';
let day = process.argv[3];
if (!day) {
  const d = new Date();
  do { d.setDate(d.getDate() + 1); } while ([0, 6].includes(d.getDay()));
  day = d.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
}
const strike = parseFloat(process.argv[4] || '730');
const cp = (process.argv[5] || 'CALL').toUpperCase();
const pos = { ticker, day, strike, cp };
const key = `${ticker}-${day}-${strike}-${cp}`;
console.log(`ib-test: ${key} via ${process.env.IB_HOST || 'host.docker.internal'}:${process.env.IB_PORT || '4001'}`);

const feed = new IBFeed();
let sawType = null;
feed.on('connected', () => { console.log('connected'); feed.subscribe(key, contractFor(pos)); });
feed.on('dataType', (k, t) => { sawType = t; console.log(`marketDataType=${t} for ${k}`); });
feed.on('bid', (k, bid, ask) => console.log(`tick ${k} bid=${bid} ask=${ask}`));
feed.on('ibError', (code, msg, k) => console.log(`ibError code=${code} key=${k}: ${msg}`));
feed.start();

setTimeout(() => {
  const q = feed.quote(key);
  console.log(JSON.stringify({ connected: feed.connected, dataType: sawType, quote: q && { bid: q.bid, ask: q.ask, dataType: q.dataType, lastBidAt: q.lastBidAt } }));
  process.exit(feed.connected && sawType != null ? 0 : 1);
}, 15000);
