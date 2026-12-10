// Real daily closes for the demo seed (services/demo.service.js).
//
// The seed fills every scripted trade at the stock's real close on its trade date and values
// the daily snapshots at each day's real close. Closes come from Alpha Vantage
// TIME_SERIES_DAILY through the cached getHistoricalDataWithMeta (6 h cache).
//
// Limits: the provider allows 5 calls a minute, and the reset runs in a 10 s serverless
// function. So history already cached fresh is used first (no call), at most MAX_CALLS
// symbols are fetched (together, in one burst), the benchmark only when a slot is left,
// and the whole step stops after TIMEOUT_MS. A symbol without usable history falls back to
// the scripted prices for that symbol only, and the reset carries on.

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CALLS = 5;
const TIMEOUT_MS = 4000;
// Usable history reaches back to the start of the seed's window and is at most this many
// days behind today (weekends and holidays included).
const MAX_STALE_DAYS = 6;

const dayKey = (date) => new Date(date).toISOString().slice(0, 10);
const addDays = (key, days) => dayKey(new Date(`${key}T00:00:00Z`).getTime() + days * DAY_MS);
const daysBetween = (fromKey, toKey) => Math.round((new Date(`${toKey}T00:00:00Z`) - new Date(`${fromKey}T00:00:00Z`)) / DAY_MS);

const defaultLog = process.env.NODE_ENV === 'test' ? () => {} : (message) => console.warn(message);

// [{ date: 'YYYY-MM-DD', close }] oldest first, valid rows only.
function normaliseHistory(history) {
  return (Array.isArray(history) ? history : [])
    .map((row) => ({ date: String(row?.date || '').slice(0, 10), close: Number(row?.close) }))
    .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && Number.isFinite(row.close) && row.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

// Why a symbol's history cannot be used for the window, or null when it can.
function unusableReason(series, windowStartKey, todayKey) {
  if (!series.length) return 'no history';
  if (series[0].date > windowStartKey) return `history starts ${series[0].date}, after the window`;
  const last = series[series.length - 1].date;
  if (daysBetween(last, todayKey) > MAX_STALE_DAYS) return `history ends ${last}`;
  return null;
}

// The close on the given day, or on the last trading day before it.
function closeOnOrBefore(series, key) {
  let found = null;
  for (const row of series) {
    if (row.date > key) break;
    found = row;
  }
  return found;
}

// The first trading day on or after the given day, before today (today has no close yet).
function tradingDayOnOrAfter(series, key, todayKey) {
  return series.find((row) => row.date >= key && row.date < todayKey) || null;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Returns { series: { SYMBOL: [{date, close}] | null }, fallbacks: { SYMBOL: reason } }.
// Never throws: any failure becomes a fallback for that symbol.
async function loadDemoCloses({
  symbols,
  benchmark = 'SPY',
  windowStart,
  now = new Date(),
  getHistory,
  isFresh,
  maxCalls = MAX_CALLS,
  timeoutMs = TIMEOUT_MS,
  log = defaultLog,
}) {
  const windowStartKey = dayKey(windowStart);
  const todayKey = dayKey(now);
  const fresh = await Promise.all(symbols.map((symbol) => Promise.resolve(isFresh(symbol)).catch(() => false)));

  // Cached symbols cost nothing; the rest share the call budget in script order.
  let calls = 0;
  const toLoad = [];
  const fallbacks = {};
  symbols.forEach((symbol, index) => {
    if (fresh[index]) toLoad.push(symbol);
    else if (calls < maxCalls) { calls += 1; toLoad.push(symbol); }
    else fallbacks[symbol] = 'skipped to stay within the provider\'s per-minute limit';
  });
  // The benchmark is not needed by the seed; fetching it warms the dashboard's cache.
  const warmBenchmark = benchmark && !symbols.includes(benchmark)
    && (await Promise.resolve(isFresh(benchmark)).catch(() => false) ? false : calls < maxCalls);
  if (warmBenchmark) calls += 1;

  const results = await withTimeout(Promise.allSettled([
    ...toLoad.map((symbol) => getHistory(symbol)),
    ...(warmBenchmark ? [getHistory(benchmark)] : []),
  ]), timeoutMs);

  const series = Object.fromEntries(symbols.map((symbol) => [symbol, null]));
  toLoad.forEach((symbol, index) => {
    if (results.timedOut) { fallbacks[symbol] = `timed out after ${timeoutMs} ms`; return; }
    const result = results[index];
    if (result.status !== 'fulfilled') { fallbacks[symbol] = result.reason?.message || 'history unavailable'; return; }
    const rows = normaliseHistory(result.value?.history ?? result.value);
    const reason = unusableReason(rows, windowStartKey, todayKey);
    if (reason) fallbacks[symbol] = reason;
    else series[symbol] = rows;
  });

  for (const [symbol, reason] of Object.entries(fallbacks)) {
    log(`Demo seed: using scripted prices for ${symbol} (${reason}).`);
  }
  return { series, fallbacks, calls };
}

module.exports = {
  loadDemoCloses,
  closeOnOrBefore,
  tradingDayOnOrAfter,
  normaliseHistory,
  dayKey,
  addDays,
  daysBetween,
  MAX_CALLS,
};
