// Portfolio performance over a range, comparable with the S&P 500 (SPY).
//
// A plain "value now / value then" return counts a deposit as a gain. Instead, the return is
// time-weighted: the history is cut at each snapshot (one per day), each piece's return
// takes out the money deposited or withdrawn during it (Modified Dietz, flows assumed
// mid-period), and the pieces are chained into an index that starts at 1. Any range's
// return is then index(end) / index(start) - 1, so deposits never move it, and it measures
// the same thing as the benchmark's price return.
const { netDepositsAt } = require('./cash.flows');

const DAY_MS = 24 * 60 * 60 * 1000;
const RANGES = { '1W': 7, '1M': 30, '3M': 91, '1Y': 365, ALL: null };

const round = (value, decimals = 2) => Number(Number(value || 0).toFixed(decimals));
const dayKey = (date) => new Date(date).toISOString().slice(0, 10);

// Last snapshot of each UTC day before today, then the live value now.
function dailyPoints(history = [], current) {
  const today = dayKey(current.date);
  const byDay = new Map();
  for (const point of history) {
    const date = new Date(point.date || point.captured_at);
    const value = Number(point.total_value);
    if (Number.isNaN(date.getTime()) || !Number.isFinite(value)) continue;
    const key = dayKey(date);
    if (key === today) continue;
    const previous = byDay.get(key);
    if (!previous || previous.date <= date) byDay.set(key, { date, value });
  }
  return [...byDay.values()]
    .sort((a, b) => a.date - b.date)
    .concat({ date: new Date(current.date), value: Number(current.total_value || 0) });
}

// [{ date, value, index }]: the time-weighted index at each point.
function timeWeightedIndex(points, cashFlows = []) {
  let index = 1;
  return points.map((point, i) => {
    if (i > 0) {
      const previous = points[i - 1];
      const flow = netDepositsAt(cashFlows, point.date) - netDepositsAt(cashFlows, previous.date);
      const base = previous.value + flow / 2;
      const periodReturn = base > 0 ? (point.value - previous.value - flow) / base : 0;
      index *= 1 + periodReturn;
    }
    return { ...point, index };
  });
}

// The last item dated on or before `date`, else the first item.
function startingItem(items, date) {
  let found = null;
  for (const item of items) {
    if (item.date <= date) found = item;
    else break;
  }
  return found || items[0] || null;
}

function closesOf(benchmarkHistory = []) {
  return benchmarkHistory
    .map((row) => ({ date: new Date(`${row.date}T21:00:00Z`), close: Number(row.close) }))
    .filter((row) => !Number.isNaN(row.date.getTime()) && Number.isFinite(row.close) && row.close > 0)
    .sort((a, b) => a.date - b.date);
}

// One range's figures. `from` is the date the range really starts: later than asked for
// when the account (or the benchmark data) is younger than the range.
function rangeFigures({ indexed, closes, days, now }) {
  const wanted = days ? new Date(now.getTime() - days * DAY_MS) : indexed[0].date;
  const start = startingItem(indexed, wanted);
  const end = indexed[indexed.length - 1];

  const figures = {
    from: start.date.toISOString(),
    portfolio_return_percent: round((end.index / start.index - 1) * 100),
    benchmark_return_percent: null,
    benchmark_from: null,
  };

  if (closes.length) {
    const base = startingItem(closes, start.date);
    const last = closes[closes.length - 1];
    figures.benchmark_return_percent = round((last.close / base.close - 1) * 100);
    figures.benchmark_from = base.date.toISOString().slice(0, 10);
  }
  return figures;
}

// The dashboard's performance block: the chart series (portfolio index and benchmark
// closes, which the client rebases to the selected range) and each range's returns.
function buildPerformance({
  history = [],
  current,
  cashFlows = [],
  benchmarkHistory = [],
  benchmarkSymbol = 'SPY',
  benchmarkStale = false,
  now = new Date(),
}) {
  const indexed = timeWeightedIndex(dailyPoints(history, { ...current, date: current?.date || now }), cashFlows);
  const closes = closesOf(benchmarkHistory);

  const ranges = Object.fromEntries(
    Object.entries(RANGES).map(([name, days]) => [name, rangeFigures({ indexed, closes, days, now })])
  );

  return {
    method: 'time_weighted',
    ranges,
    series: indexed.map((point) => ({ date: point.date.toISOString(), index: round(point.index, 6) })),
    benchmark: {
      symbol: benchmarkSymbol,
      stale: Boolean(benchmarkStale),
      as_of: closes.length ? closes[closes.length - 1].date.toISOString().slice(0, 10) : null,
      series: closes.map((row) => ({ date: row.date.toISOString().slice(0, 10), close: row.close })),
    },
  };
}

// Time-weighted return over the last `days` days, in percent (for the day / week / month
// summaries the risk and recommendation cards use).
function timeWeightedReturn({ history = [], current, cashFlows = [], days, now = new Date() }) {
  const indexed = timeWeightedIndex(dailyPoints(history, { ...current, date: current?.date || now }), cashFlows);
  return rangeFigures({ indexed, closes: [], days, now }).portfolio_return_percent;
}

module.exports = { buildPerformance, timeWeightedReturn, timeWeightedIndex, dailyPoints, RANGES };
