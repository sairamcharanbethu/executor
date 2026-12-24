'use strict';
/*
 * US market early closes (13:00 ET), so 0DTE positions are force-sold
 * before the session actually ends. Pure, no I/O.
 *
 * Rules match the published NYSE 2026-2028 calendar:
 *   - Friday after Thanksgiving
 *   - Dec 24 when Mon-Thu (on a Friday it is the observed holiday)
 *   - Jul 3 when Mon-Thu (on a Friday it is the observed holiday)
 * EARLY_CLOSE_DATES (comma-separated YYYY-MM-DD) adds unscheduled ones.
 * Some ETF options trade until 13:15 on these days; 13:00 is used for
 * all contracts because it is safe for every one of them.
 */
const REGULAR_CLOSE = 16 * 60;
const EARLY_CLOSE = 13 * 60;

function isEarlyClose(day, extraDates) {
  const extra = extraDates != null ? extraDates : process.env.EARLY_CLOSE_DATES;
  if (String(extra || '').split(',').some(d => d.trim() === day)) return true;
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) return false;
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  const date = parseInt(m[2], 10);
  if (m[1] === '11') return weekday === 5 && date >= 23 && date <= 29;
  const eve = (m[1] === '12' && date === 24) || (m[1] === '07' && date === 3);
  return eve && weekday >= 1 && weekday <= 4;
}

function closeMinutesFor(day) {
  return isEarlyClose(day) ? EARLY_CLOSE : REGULAR_CLOSE;
}

// Forced-sale time (minutes since ET midnight) for a trading day. An
// early close keeps the configured distance from the bell: 15:50 -> 12:50.
// A time already before that day's close (e.g. FORCE_EXIT_ET=12:50 set by
// hand for the half day) is used as is, never shifted a second time.
function forceExitMinutesFor(day, configuredMinutes) {
  const close = closeMinutesFor(day);
  return configuredMinutes < close ? configuredMinutes
    : configuredMinutes - (REGULAR_CLOSE - close);
}

module.exports = { isEarlyClose, closeMinutesFor, forceExitMinutesFor };
