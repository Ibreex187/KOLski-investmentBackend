// Time-weighted range returns (services/performance.service.js) and change since the last
// close (services/portfolio.valuation.js).
const { buildPerformance, timeWeightedReturn } = require('../services/performance.service');
const { valueHoldings, summarizeValuation } = require('../services/portfolio.valuation');

const NOW = new Date('2026-12-09T15:00:00Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);
const snapshot = (n, totalValue) => ({ date: daysAgo(n).toISOString(), total_value: totalValue });
const flow = (n, amount) => ({ date: daysAgo(n), amount });

describe('time-weighted returns', () => {
  it('does not count a deposit inside the range as a gain', () => {
    // 10,000 for 20 days with no growth, then a 5,000 deposit: value 15,000, return 0.
    const history = [snapshot(20, 10000), snapshot(10, 10000), snapshot(5, 15000), snapshot(1, 15000)];
    const cashFlows = [flow(30, 10000), flow(7, 5000)];

    const performance = buildPerformance({ history, current: { total_value: 15000 }, cashFlows, now: NOW });

    expect(performance.ranges['1M'].portfolio_return_percent).toBe(0);
    expect(performance.ranges.ALL.portfolio_return_percent).toBe(0);
    // A plain value comparison would have said +50%.
  });

  it('does not count a withdrawal as a loss', () => {
    const history = [snapshot(10, 10000), snapshot(5, 7000)];
    const cashFlows = [flow(30, 10000), flow(7, -3000)];

    expect(timeWeightedReturn({ history, current: { total_value: 7000 }, cashFlows, days: 30, now: NOW })).toBe(0);
  });

  it('chains growth across periods, ignoring the money added', () => {
    // +10% on 1,000, then 1,100 deposited (2,200), then +10% again: 2,420. TWR = 1.1 x 1.1 - 1.
    const history = [snapshot(20, 1000), snapshot(10, 1100), snapshot(9, 2200)];
    const cashFlows = [flow(25, 1000), flow(9.5, 1100)];

    const performance = buildPerformance({ history, current: { total_value: 2420 }, cashFlows, now: NOW });

    expect(performance.ranges.ALL.portfolio_return_percent).toBeCloseTo(21, 0);
    expect(performance.series[0].index).toBe(1);
    expect(performance.method).toBe('time_weighted');
  });

  it('starts each range at the account\'s first point when the account is younger than the range', () => {
    const history = [snapshot(20, 1000)];
    const performance = buildPerformance({ history, current: { total_value: 1100 }, cashFlows: [flow(21, 1000)], now: NOW });

    expect(performance.ranges['1Y'].from).toBe(daysAgo(20).toISOString());
    expect(performance.ranges['1Y'].portfolio_return_percent).toBe(10);
    expect(performance.ranges['1W'].portfolio_return_percent).toBe(10); // nothing between: same start
  });

  it('keeps one point per day, the latest, and uses the live value for today', () => {
    const history = [
      { date: '2026-12-07T10:00:00Z', total_value: 900 },
      { date: '2026-12-07T20:00:00Z', total_value: 1000 },
      { date: '2026-12-09T09:00:00Z', total_value: 5 }, // today: replaced by the live value
    ];
    const performance = buildPerformance({ history, current: { total_value: 1050 }, cashFlows: [flow(9, 1000)], now: NOW });

    expect(performance.series).toHaveLength(2);
    expect(performance.ranges.ALL.portfolio_return_percent).toBe(5);
  });

  it('measures the benchmark over the same range, and reports stale data', () => {
    const benchmarkHistory = [
      { date: '2026-12-08', close: 110 },
      { date: '2026-11-01', close: 100 },
      { date: '2026-12-02', close: 105 },
    ];
    const performance = buildPerformance({
      history: [snapshot(40, 1000)],
      current: { total_value: 1000 },
      cashFlows: [flow(41, 1000)],
      benchmarkHistory,
      benchmarkStale: true,
      now: NOW,
    });

    expect(performance.ranges.ALL).toMatchObject({ benchmark_return_percent: 10, benchmark_from: '2026-11-01' });
    expect(performance.ranges['1W']).toMatchObject({ benchmark_return_percent: 10, benchmark_from: '2026-11-01' });
    expect(performance.benchmark).toMatchObject({ symbol: 'SPY', stale: true, as_of: '2026-12-08' });
    expect(performance.benchmark.series.map((row) => row.date)).toEqual(['2026-11-01', '2026-12-02', '2026-12-08']);
  });
});

describe('change since last close', () => {
  const holdings = [
    { symbol: 'AAPL', name: 'Apple', shares: 10, average_price: 100 },
    { symbol: 'MSFT', name: 'Microsoft', shares: 2, average_price: 300 },
    { symbol: 'NVDA', name: 'Nvidia', shares: 5, average_price: 50 },
  ];
  const quotes = {
    AAPL: { price: 110, previousClose: 105 }, // Finnhub: +50
    MSFT: { price: 320, change: -10 }, // Alpha Vantage: previous close 330, -20
  };
  const getQuote = async (symbol) => {
    if (!quotes[symbol]) throw new Error('no quote');
    return { symbol, ...quotes[symbol] };
  };

  it('adds up shares x (price - previous close) over holdings with a known close', async () => {
    const valuation = await valueHoldings({ cashBalance: 1000, holdings, getQuote });
    const summary = summarizeValuation({ valuation, cashBalance: 1000, netDeposits: 2000 });
    const nvda = valuation.holdings.find((h) => h.symbol === 'NVDA');

    expect(valuation.holdings.map((h) => h.change_since_last_close)).toEqual([50, -20, null]);
    expect(nvda).toMatchObject({ price_source: 'average_cost', previous_close: null });
    expect(summary.change_since_last_close).toBe(30);
    // total value 1000 + 1100 + 640 + 250 = 2990; at the close it was 2960.
    expect(summary.change_since_last_close_percent).toBeCloseTo((30 / 2960) * 100, 6);
  });

  it('is null, not zero, when no previous close is known', async () => {
    const valuation = await valueHoldings({ cashBalance: 0, holdings: [holdings[2]], getQuote });
    const summary = summarizeValuation({ valuation });

    expect(summary.change_since_last_close).toBeNull();
    expect(summary.change_since_last_close_percent).toBeNull();
  });
});
