# SAM Signal Executor

Receives Discord channel-monitor webhooks carrying SAM 0DTE option
signals, parses and risk-checks them, and (only when explicitly
enabled) places 1-contract entries via the SnapTrade Personal API,
with live auto-exits driven by IB Gateway OPRA bid ticks.

## Safety model

- **Shadow by default.** Live entries require `LIVE_TRADING=1`,
  SnapTrade credentials in env, a non-blank `SIGNAL_AUTHOR_ALLOWLIST`,
  and no `KILL` file in `DATA_DIR`. The kill switch is re-checked
  before every entry.
- **Approved authors only.** `SIGNAL_AUTHOR_ALLOWLIST` is a
  comma-separated list of Discord author names (exact match). Signals
  from anyone else are rejected, in shadow mode too. If it is blank,
  live entries are refused even with `LIVE_TRADING=1`: the executor
  logs an error, alerts, and simulates new signals instead. It keeps
  running so that open live positions still get their exits.
- Scope is allowlist-driven (`TICKERS`, default `SPY,IWM`); SPX is
  hard-blocked in code. 1 contract per idea, no adds, max open cap,
  duplicate-contract and stale-signal guards (`guards.js`).
- Entries: limit at signal ask + `SLIPPAGE` (default $0.03).
- Entry hours: Mon-Fri from 09:30 ET until `ENTRY_CUTOFF_MINUTES`
  (default 20) before the forced sale, so 15:30 ET with the default
  15:50 force-exit and 12:30 ET on early-close days. Later signals
  are skipped but still recorded for research until 16:00 ET.
  Applies to live and shadow entries.
- Exits (market sells, on live OPRA bid only — stale/delayed/bad
  data never triggers stop/trail): stop -25% from fill, trailing
  take-profit arms at +30% and exits on 15pp giveback from peak,
  force-exit 15:50 ET (12:50 on 13:00 early-close days,
  `market-hours.js`). Exit claims are single-fire; holdings are
  re-checked before selling so a manual exit is never double-sold.
- `TRAIL_GIVEBACK_GAIN_PCT` (default 0, off) widens the trail for big
  winners to a share of the peak gain. `tune-exits.js` scores it
  against the current rule.
- A signal whose bid is already at the stop for a fill at the ask is
  skipped: it would be stopped out by the spread alone.
- IB is read-only market data (`ibfeed.js`); orders never go
  through IB.

## Shadow research (never gates live trading)

Every genuine in-window signal is recorded (`recorder.js`:
bid/ask paths) and tagged for offline analysis: ZeroGEX gamma
context (`gamma.js`) and session context — Asia-range-wide vs
trailing 20-day median + London-direction-agree (`session.js`).
`tune-exits.js` runs nightly over the recordings: exit-parameter
grid, entry-price variants, scale-out variants, spread/time/
ticker/gamma/session filters, daily-loss sequencing, and an
underlying-level exit test (spot-stop 10/15/20/30bp + VWAP break).
Nothing from shadow goes live without explicit approval after
recorded evidence.

## Run

```sh
npm install
node test-exit.js   # unit tests, no deps beyond dev
node test-live-gate.js   # live-entry gate, against a fake broker
node test-entry-cutoff.js   # entry cutoff, broker and clock stubbed
node executor.js    # shadow unless env enables live (see .env.example)
node tune-exits.js /path/to/data --sequencing
```

Docker: `docker build -t signal-executor .` (see `Dockerfile`).
Dashboard/health on `PORT` (default 8080): `/health`, `/status`.

`npm test` runs every `test-*.js` file. The order flow tests use mocked
brokers and need no install, keys or network.
