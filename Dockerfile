# Signal executor. Internal-only on the discord-relay network; no
# published port, no Traefik. Live trading gated by env + KILL file.
# IB Gateway market data reached via host.docker.internal (extra_hosts
# in compose); read-only quotes only, orders via SnapTrade.
FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY executor.js live.js ibfeed.js exit-logic.js market-hours.js underlying.js underlying-research.js guards.js alerts.js watchdog.js dashboard.js recorder.js gamma.js session.js tune-exits.js ib-test.js test-exit.js test-entry-cutoff.js ./
CMD ["node", "executor.js"]
