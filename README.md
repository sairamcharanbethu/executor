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
  15:50 force-exit. Later signals are skipped but still recorded for
  research until 16:00 ET. Applies to live and shadow entries.
- Exits: see the exit plan below. All are market sells. Exit claims are
  single-fire; holdings are re-checked before selling so a manual exit
  is never double-sold.
- A signal whose bid is already at the stop for a fill at the ask is
  skipped: it would be stopped out by the spread alone.
- IB is read-only market data (`ibfeed.js`); orders never go
  through IB.

## Exit plan

The Discord alert only says when to enter. For each live trade the
executor sells at whichever of these happens first:

| When | Rule | Status | Setting |
|---|---|---|---|
| The trade is losing | Option bid is 25% below the fill | On | `STOP_PCT=0.25` |
| The idea is wrong | The ETF closes a 1-minute bar this far against the entry (15 = 0.15%) | Off | `UNDERLYING_STOP_BP=0` |
| The idea is wrong | The ETF closes a 1-minute bar through VWAP the wrong way, if the trade started on the right side | Off | `UNDERLYING_VWAP_EXIT=0` |
| The trade is winning | After the bid reaches +30%, it falls back 15 points of the fill price from its peak | On | `TRAIL_ARM_PCT=0.30`, `TRAIL_GIVEBACK_PCT=0.15` |
| The trade won big | Lets the trail give back a share of the peak gain instead, when that is wider | Off | `TRAIL_GIVEBACK_GAIN_PCT=0` |
| The trade is going nowhere | This many minutes after the fill the bid is not above the fill, and the trail has not started | Off | `TIME_STOP_MINUTES=0` |
| The day is ending | 15:50 ET, or 12:50 on 13:00 early closes (`market-hours.js`) | On | `FORCE_EXIT_ET=15:50` |

**None of these numbers is proven yet**, including the ones that are on.
`tune-exits.js` compares the alternatives on recorded signals; the rules
that are off stay off until that evidence supports a value.

Price data: option rules need a live OPRA bid, and stale, delayed or bad
quotes never trigger them. ETF rules use IB 1-minute bars, so the IB
login needs live SPY/IWM stock data. If bars are missing or stale, those
rules go quiet and alert while the others keep running. The end-of-day
sale needs no price at all. Simulated (shadow) trades still use the older
-25% / +60% rules, not this plan.

## When a trade loses its protection

Stops live in this process, not at the broker. The messages below go to
`DISCORD_ALERT_WEBHOOK_URL` so you can close the trade by hand. They
mention `DISCORD_ALERT_USER_ID` if it is set, and repeat every 5 minutes.

| What breaks | Who messages | How fast |
|---|---|---|
| IB disconnects, or its prices are delayed | executor | about 20-25 seconds |
| Prices stop arriving for one contract | executor | about 60-65 seconds |
| The executor crashes or hangs | `watchdog.js` | about 2 minutes |
| The machine or its internet goes down | an outside monitor on `HEALTHCHECK_URL` | set there |

The watchdog must run separately, on the same data folder and `.env`. In
compose, with your own image name and data path:

```yaml
  executor-watchdog:
    image: signal-executor
    command: node watchdog.js
    env_file: .env
    volumes: ["./data:/app/data:ro"]
    restart: unless-stopped
```

It needs the same network access as the executor, to reach Discord.
The outside monitor gets a plain request once a minute with no trade
details. Without one, a full outage sends nothing.

## Shadow research (never gates live trading)

Every genuine in-window signal is recorded (`recorder.js`:
bid/ask paths) and tagged for offline analysis: ZeroGEX gamma
context (`gamma.js`) and session context — Asia-range-wide vs
trailing 20-day median + London-direction-agree (`session.js`).
`tune-exits.js` runs nightly over the recordings: exit-parameter
grid, time stops (10/20/30/45 min), entry-price variants, scale-out variants, spread/time/
ticker/gamma/session filters, daily-loss sequencing, and an
underlying-level exit test (spot-stop 10/15/20/30bp + VWAP break).
That test also compares six offline-only ideas (`underlying-research.js`):
9/21 EMA cross on 1- and 5-minute bars, RSI(14) through 50 on 5-minute
bars, a close through the nearest support/resistance (previous day's
high/low, first 30 minutes' range) or gamma level, and selling at the
next such level in the trade's favour. Only levels known at the signal
are used.
Nothing from shadow goes live without explicit approval after
recorded evidence.

## Run

```sh
npm install
node test-exit.js   # unit tests, no deps beyond dev
node test-live-gate.js   # live-entry gate, against a fake broker
node test-entry-cutoff.js   # entry cutoff, broker and clock stubbed
node test-exit-plan.js   # ETF and time-stop exits, brokers mocked
node test-protection.js   # messages when a stop can't work, brokers mocked
node test-dashboard.js   # dashboard page on mocked status
node executor.js    # shadow unless env enables live (see .env.example)
node tune-exits.js /path/to/data --sequencing
```

Docker: `docker build -t signal-executor .` (see `Dockerfile`).
Dashboard/health on `PORT` (default 8080): `/health`, `/status`.

`npm test` runs every `test-*.js` file. The order flow tests use mocked
brokers and need no install, keys or network.
