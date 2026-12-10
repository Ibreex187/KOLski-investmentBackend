// Demo seed with real daily closes (mocked history) against an in-memory MongoDB.

const { startMemoryMongo, stopMemoryMongo, resetCollections } = require('./helpers/memory.mongo');
const UserModel = require('../models/user.model');
const TransactionModel = require('../models/transaction.model');
const NotificationModel = require('../models/notification.model');
const PortfolioModel = require('../models/portfolio.model');
const PortfolioSnapshotModel = require('../models/portfolio.snapshot.model');
const WatchlistModel = require('../models/watchlist.model');
const demoService = require('../services/demo.service');
const { loadDemoCloses, closeOnOrBefore, dayKey, addDays } = require('../services/demo.prices');
const { loadCashFlows } = require('../services/cash.flows');
const { dailyPoints, timeWeightedIndex } = require('../services/performance.service');

jest.setTimeout(120000);

const DAY_MS = 24 * 60 * 60 * 1000;
const STOCKS = ['AAPL', 'MSFT', 'TSLA', 'JPM', 'JNJ'];
const START = { AAPL: 230, MSFT: 420, TSLA: 260, JPM: 240, JNJ: 155, SPY: 600 };

// Weekday closes from 120 days ago to yesterday: a seeded walk of up to ±2% a day.
function mockHistory(symbol, now = new Date()) {
  let seed = symbol.split('').reduce((sum, c) => sum + c.charCodeAt(0), 0);
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const todayKey = dayKey(now);
  const rows = [];
  let close = START[symbol];
  for (let n = 120; n >= 1; n -= 1) {
    const key = addDays(todayKey, -n);
    const weekday = new Date(`${key}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    close = Math.round(close * (1 + (rand() - 0.5) * 0.04) * 100) / 100;
    rows.push({ date: key, close, volume: 1000, symbol });
  }
  return rows.reverse(); // newest first, like the provider
}

const histories = Object.fromEntries([...STOCKS, 'SPY'].map((s) => [s, mockHistory(s)]));
const series = (symbol) => [...histories[symbol]].sort((a, b) => a.date.localeCompare(b.date));
const lastClose = (symbol) => histories[symbol][0].close;
const livePrice = (symbol) => Math.round(lastClose(symbol) * 1.005 * 100) / 100;

function deps(overrides = {}) {
  return {
    getQuote: async (symbol) => ({ symbol, price: livePrice(symbol) }),
    getHistory: jest.fn(async (symbol) => ({ history: histories[symbol], stale: false })),
    isHistoryFresh: async () => false,
    log: jest.fn(),
    ...overrides,
  };
}

const daysAgoOf = (date) => Math.round((Date.now() - new Date(date).getTime()) / DAY_MS);

beforeAll(async () => { await startMemoryMongo(); });
afterAll(async () => { await stopMemoryMongo(); });
beforeEach(async () => {
  await resetCollections();
  await UserModel.deleteMany({});
  await WatchlistModel.deleteMany({});
});

describe('demo seed with real daily closes', () => {
  it('fills every trade at the real close of its (trading) day', async () => {
    const { userId } = await demoService.resetDemoAccount(deps());
    const trades = await TransactionModel.find({ userId, type: { $in: ['buy', 'sell'] } }).lean();
    expect(trades).toHaveLength(demoService.SCRIPT.filter((s) => s.type === 'buy' || s.type === 'sell').length);

    for (const trade of trades) {
      const day = dayKey(trade.createdAt);
      const row = series(trade.symbol).find((r) => r.date === day);
      expect(row).toBeDefined(); // a trading day
      expect(trade.price).toBe(row.close);
      expect(trade.total).toBeCloseTo(trade.shares * row.close, 2);
      expect(trade.metadata.price_source).toBe('daily-close');
    }

    // Notifications quote the real fill price.
    const jnj = trades.find((t) => t.symbol === 'JNJ');
    const note = await NotificationModel.findOne({ user_id: userId, 'data.symbol': 'JNJ' }).lean();
    expect(note.message).toBe(`You purchased 15 shares of JNJ at ${jnj.price.toFixed(2)}.`);
  });

  it('values each daily snapshot at that day\'s closes and ends at today\'s live value', async () => {
    const { userId } = await demoService.resetDemoAccount(deps());
    const script = demoService.priceScript(Object.fromEntries(STOCKS.map((s) => [s, series(s)])));
    const snapshots = await PortfolioSnapshotModel.find({ user_id: userId }).sort({ captured_at: 1 }).lean();
    expect(snapshots).toHaveLength(46);

    for (const snapshot of snapshots) {
      const d = daysAgoOf(snapshot.captured_at);
      const state = demoService.simulate(d, script);
      const day = dayKey(snapshot.captured_at);
      const value = [...state.holdings.entries()].reduce((sum, [symbol, h]) => (
        sum + h.shares * (d === 0 ? livePrice(symbol) : closeOnOrBefore(series(symbol), day).close)
      ), state.cash);
      expect(snapshot.total_value).toBeCloseTo(value, 1);
    }

    const portfolio = await PortfolioModel.findOne({ user_id: userId }).lean();
    const final = demoService.simulate(0, script);
    const live = [...final.holdings.entries()].reduce((sum, [s, h]) => sum + h.shares * livePrice(s), portfolio.cash_balance);
    expect(snapshots[snapshots.length - 1].total_value).toBeCloseTo(live, 1);
  });

  it('never moves more in a day than the underlying prices did', async () => {
    const { userId } = await demoService.resetDemoAccount(deps());
    const snapshots = await PortfolioSnapshotModel.find({ user_id: userId }).sort({ captured_at: 1 }).lean();
    const portfolio = await PortfolioModel.findOne({ user_id: userId }).lean();
    const script = demoService.priceScript(Object.fromEntries(STOCKS.map((s) => [s, series(s)])));
    const final = demoService.simulate(0, script);
    const current = {
      date: new Date(),
      total_value: [...final.holdings.entries()].reduce((sum, [s, h]) => sum + h.shares * livePrice(s), portfolio.cash_balance),
    };
    const indexed = timeWeightedIndex(dailyPoints(snapshots, current), await loadCashFlows(userId));

    const priceOn = (symbol, date) => (dayKey(date) === dayKey(new Date()) ? livePrice(symbol) : closeOnOrBefore(series(symbol), dayKey(date)).close);
    for (let i = 1; i < indexed.length; i += 1) {
      const move = Math.abs(indexed[i].index / indexed[i - 1].index - 1);
      const underlying = Math.max(...STOCKS.map((s) => Math.abs(priceOn(s, indexed[i].date) / priceOn(s, indexed[i - 1].date) - 1)));
      expect(move).toBeLessThanOrEqual(underlying + 1e-4);
    }
  });

  it('falls back to the scripted prices for a symbol without history, and says which', async () => {
    const d = deps({
      getHistory: jest.fn(async (symbol) => {
        if (symbol === 'TSLA') throw new Error('No history available for TSLA');
        return { history: histories[symbol] };
      }),
    });
    const { userId } = await demoService.resetDemoAccount(d);
    const trades = await TransactionModel.find({ userId, type: { $in: ['buy', 'sell'] } }).lean();

    const scripted = demoService.SCRIPT.filter((s) => s.symbol === 'TSLA').map((s) => s.price).sort();
    expect(trades.filter((t) => t.symbol === 'TSLA').map((t) => t.price).sort()).toEqual(scripted);
    expect(trades.filter((t) => t.symbol === 'TSLA').every((t) => t.metadata.price_source === 'demo-seed')).toBe(true);
    expect(trades.filter((t) => t.symbol !== 'TSLA').every((t) => t.metadata.price_source === 'daily-close')).toBe(true);
    expect(d.log).toHaveBeenCalledWith(expect.stringContaining('TSLA'));
    expect(d.log.mock.calls.flat().join(' ')).not.toMatch(/apikey|key=/i);
  });

  it('still resets when no history is available at all', async () => {
    const d = deps({ getHistory: jest.fn(async () => { throw new Error('Market data provider limit reached'); }) });
    const { userId } = await demoService.resetDemoAccount(d);
    const trades = await TransactionModel.find({ userId, type: { $in: ['buy', 'sell'] } }).lean();
    expect(trades.every((t) => t.metadata.price_source === 'demo-seed')).toBe(true);
    expect(d.log).toHaveBeenCalledTimes(STOCKS.length);
  });
});

describe('loadDemoCloses call budget', () => {
  const windowStart = new Date(Date.now() - 45 * DAY_MS);

  it('makes at most 5 provider calls and leaves the benchmark out when the stocks use them all', async () => {
    const getHistory = jest.fn(async (symbol) => ({ history: histories[symbol] }));
    const result = await loadDemoCloses({ symbols: STOCKS, windowStart, getHistory, isFresh: async () => false, log: () => {} });
    expect(result.calls).toBe(5);
    expect(getHistory.mock.calls.map(([s]) => s)).toEqual(STOCKS);
    expect(Object.values(result.series).every(Boolean)).toBe(true);
  });

  it('uses fresh cached history without counting it, and warms the benchmark with a spare call', async () => {
    const getHistory = jest.fn(async (symbol) => ({ history: histories[symbol] }));
    const result = await loadDemoCloses({ symbols: STOCKS, windowStart, getHistory, isFresh: async (s) => s !== 'SPY', log: () => {} });
    expect(result.calls).toBe(1);
    expect(getHistory.mock.calls.map(([s]) => s)).toEqual([...STOCKS, 'SPY']);
  });

  it('skips symbols beyond the budget and gives up after the time limit', async () => {
    const log = jest.fn();
    const slow = jest.fn(() => new Promise(() => {}));
    const result = await loadDemoCloses({ symbols: STOCKS, windowStart, getHistory: slow, isFresh: async () => false, maxCalls: 3, timeoutMs: 50, log });
    expect(slow).toHaveBeenCalledTimes(3);
    expect(Object.values(result.series).every((s) => s === null)).toBe(true);
    expect(result.fallbacks.JPM).toMatch(/per-minute limit/);
    expect(result.fallbacks.AAPL).toMatch(/timed out/);
    expect(log).toHaveBeenCalledTimes(5);
  });

  it('rejects history that does not cover the window or is too old', async () => {
    const old = histories.AAPL.map((r) => ({ ...r, date: addDays(r.date, -30) }));
    const short = histories.MSFT.slice(0, 10);
    const getHistory = async (symbol) => ({ history: symbol === 'AAPL' ? old : symbol === 'MSFT' ? short : histories[symbol] });
    const result = await loadDemoCloses({ symbols: STOCKS, windowStart, getHistory, isFresh: async () => true, log: () => {} });
    expect(result.series.AAPL).toBeNull();
    expect(result.series.MSFT).toBeNull();
    expect(result.series.JPM).not.toBeNull();
  });
});
