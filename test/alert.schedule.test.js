// The scheduled alert check (what the cron endpoint runs), against a real in-memory MongoDB:
// market-hours gate, spacing between overlapping schedulers, the daily quote budget, and
// fair coverage of every symbol across runs.

const mongoose = require('mongoose');
const {
  startMemoryMongo,
  stopMemoryMongo,
  resetCollections,
} = require('./helpers/memory.mongo');

jest.mock('../utils/mailer', () => ({
  sendNotificationEmail: jest.fn().mockResolvedValue(undefined),
}));

const PriceAlertModel = require('../models/price.alert.model');
const NotificationModel = require('../models/notification.model');
const JobStateModel = require('../models/job.state.model');
const { runScheduledAlertCheck } = require('../services/alert.schedule');
const { getUsMarketSession } = require('../utils/market.hours');
const marketQuota = require('../utils/market.quota');
const marketService = require('../services/market.service');

jest.setTimeout(120000);

// Wednesday 9 December 2026, 10:00 in New York (EST, UTC-5): market open.
const OPEN = new Date('2026-12-09T15:00:00Z');
const minutesAfter = (date, minutes) => new Date(date.getTime() + minutes * 60 * 1000);

const quotes = (prices) => jest.fn(async (symbol) => {
  if (!(symbol in prices)) throw new Error(`no quote for ${symbol}`);
  return { symbol, price: prices[symbol], source: 'live' };
});

const createAlert = (overrides = {}) => PriceAlertModel.create({
  user_id: new mongoose.Types.ObjectId(),
  symbol: 'AAPL',
  target_price: 180,
  direction: 'above',
  ...overrides,
});

const ENV_KEYS = [
  'ALERT_DAILY_QUOTE_BUDGET',
  'ALERT_MAX_SYMBOLS_PER_RUN',
  'ALERT_MIN_RUN_GAP_MINUTES',
  'MARKET_DATA_DAILY_LIMIT',
  'MARKET_DATA_TRADING_RESERVE',
  'FINNHUB_API_KEY',
  'FINNHUB_MAX_CALLS_PER_MINUTE',
];

// Lifts the budget and reserve so pacing never gets in the way of what a test is checking.
const noQuotaLimits = () => {
  process.env.ALERT_DAILY_QUOTE_BUDGET = '1000';
  process.env.MARKET_DATA_DAILY_LIMIT = '1000';
  process.env.MARKET_DATA_TRADING_RESERVE = '0';
};

beforeAll(async () => {
  await startMemoryMongo();
});

afterAll(async () => {
  await stopMemoryMongo();
});

beforeEach(async () => {
  await resetCollections();
  await JobStateModel.deleteMany({});
  ENV_KEYS.forEach((key) => delete process.env[key]);
});

describe('US market session', () => {
  it.each([
    ['2026-12-09T15:00:00Z', true, null, 'winter, 10:00 EST'],
    ['2026-12-09T14:00:00Z', false, 'before_open', 'winter, 09:00 EST'],
    ['2026-12-09T20:30:00Z', true, null, 'winter, 15:30 EST (Vercel sweep)'],
    ['2026-12-09T21:30:00Z', true, null, 'winter, 16:30 EST, inside the closing-price window'],
    ['2026-12-09T21:45:00Z', false, 'after_close', 'winter, 16:45 EST, window over'],
    ['2026-07-01T13:35:00Z', true, null, 'summer, 09:35 EDT'],
    ['2026-07-01T20:30:00Z', true, null, 'summer, 16:30 EDT (Vercel sweep, closing price)'],
    ['2026-07-01T21:00:00Z', false, 'after_close', 'summer, 17:00 EDT'],
    ['2026-12-12T16:00:00Z', false, 'weekend', 'Saturday'],
    ['2026-12-13T16:00:00Z', false, 'weekend', 'Sunday'],
  ])('%s -> open %s (%s; %s)', (iso, open, reason) => {
    const session = getUsMarketSession(new Date(iso));
    expect(session.open).toBe(open);
    expect(session.reason).toBe(reason);
  });
});

describe('runScheduledAlertCheck', () => {
  it('outside market hours returns a reason without calling the market-data provider', async () => {
    await createAlert({ target_price: 1 });
    const getQuote = quotes({ AAPL: 50 });

    const result = await runScheduledAlertCheck({ now: new Date('2026-12-12T16:00:00Z'), getQuote });

    expect(result).toMatchObject({ ran: false, skippedReason: 'weekend', symbolsChecked: [] });
    expect(getQuote).not.toHaveBeenCalled();
  });

  it('checks prices during market hours and returns a JSON summary', async () => {
    await createAlert({ symbol: 'AAPL', target_price: 1 });
    await createAlert({ symbol: 'MSFT', target_price: 1000 });

    const result = await runScheduledAlertCheck({ now: OPEN, getQuote: quotes({ AAPL: 50, MSFT: 50 }) });

    expect(result).toMatchObject({
      ran: true,
      skippedReason: null,
      symbolsChecked: expect.arrayContaining(['AAPL', 'MSFT']),
      checkedCount: 2,
      triggeredCount: 1,
      quoteProvider: 'alphavantage',
      mode: 'paced',
      quotes: { alertUsedToday: 2, alertBudget: 10, providerDailyLimit: 25, tradingReserve: 15 },
    });
    expect(Object.keys(result.quotes).sort()).toEqual(
      ['alertBudget', 'alertUsedToday', 'alphaVantageUsedToday', 'providerDailyLimit', 'tradingReserve']
    );
    expect(result.market).toMatchObject({ open: true });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('does nothing, and requests no quotes, when no alert is active', async () => {
    await createAlert({ status: 'triggered', triggered: true, notificationSent: true });
    const getQuote = quotes({ AAPL: 1 });

    const result = await runScheduledAlertCheck({ now: OPEN, getQuote });

    expect(result.skippedReason).toBe('no_active_alerts');
    expect(getQuote).not.toHaveBeenCalled();
  });

  it('skips a run that starts within the minimum gap of the previous one, without quotes', async () => {
    noQuotaLimits();
    await createAlert();
    const getQuote = quotes({ AAPL: 1 });

    await runScheduledAlertCheck({ now: OPEN, getQuote });
    const second = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 5), getQuote });
    const third = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 15), getQuote });

    expect(second).toMatchObject({ ran: false, skippedReason: 'recent_run' });
    expect(third.ran).toBe(true);
    expect(getQuote).toHaveBeenCalledTimes(2);
  });

  it('lets exactly one of two concurrent runs go ahead, so one alert gets one notification', async () => {
    await createAlert({ target_price: 1 });

    const results = await Promise.all([
      runScheduledAlertCheck({ now: OPEN, getQuote: quotes({ AAPL: 50 }) }),
      runScheduledAlertCheck({ now: OPEN, getQuote: quotes({ AAPL: 50 }) }),
    ]);

    expect(results.filter((r) => r.ran)).toHaveLength(1);
    expect(results.filter((r) => r.skippedReason === 'recent_run')).toHaveLength(1);
    expect(await NotificationModel.countDocuments()).toBe(1);
  });

  it('covers every symbol across consecutive runs when there are more symbols than the per-run limit', async () => {
    noQuotaLimits();
    process.env.ALERT_MAX_SYMBOLS_PER_RUN = '2';
    const symbols = ['A', 'B', 'C', 'D', 'E'];
    for (const symbol of symbols) await createAlert({ symbol, target_price: 1000 });
    const getQuote = quotes(Object.fromEntries(symbols.map((s) => [s, 1])));

    const checked = [];
    for (let run = 0; run < 3; run += 1) {
      const result = await runScheduledAlertCheck({ now: minutesAfter(OPEN, run * 15), getQuote });
      checked.push(...result.symbolsChecked);
    }

    expect(new Set(checked)).toEqual(new Set(symbols));
    // No symbol came round twice before all five had been checked once.
    expect(new Set(checked.slice(0, 5)).size).toBe(5);
  });

  it('stays inside the alert quote budget, then resets on the next UTC day', async () => {
    process.env.ALERT_DAILY_QUOTE_BUDGET = '3';
    process.env.MARKET_DATA_TRADING_RESERVE = '0';
    process.env.ALERT_MAX_SYMBOLS_PER_RUN = '2';
    for (const symbol of ['A', 'B', 'C', 'D']) await createAlert({ symbol, target_price: 1000 });
    const getQuote = quotes({ A: 1, B: 1, C: 1, D: 1 });

    const first = await runScheduledAlertCheck({ now: OPEN, getQuote });
    const second = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 4 * 60), getQuote });
    const third = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 5 * 60), getQuote });
    const nextDay = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 24 * 60), getQuote });

    expect(first.symbolsChecked).toHaveLength(2);
    expect(second.symbolsChecked).toHaveLength(1);
    expect(third).toMatchObject({ ran: false, skippedReason: 'daily_quote_budget_used' });
    expect(third.quotes.alertUsedToday).toBe(3);
    expect(nextDay.symbolsChecked).toHaveLength(2);
    expect(getQuote).toHaveBeenCalledTimes(5);
  });

  it('never uses the calls reserved for trading', async () => {
    await createAlert({ symbol: 'A', target_price: 1000 });
    await createAlert({ symbol: 'B', target_price: 1000 });
    const getQuote = quotes({ A: 1, B: 1 });

    // Users have already made 9 provider calls today: 25 - 15 reserved leaves 1 for alerts.
    for (let i = 0; i < 9; i += 1) await marketQuota.recordProviderCall(OPEN);
    const one = await runScheduledAlertCheck({ now: OPEN, getQuote });

    // One more user call reaches the reserve: alerts must stop, whatever their own budget.
    await marketQuota.recordProviderCall(OPEN);
    const none = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 180), getQuote });

    expect(one.symbolsChecked).toHaveLength(1);
    expect(none).toMatchObject({ ran: false, skippedReason: 'trading_reserve' });
    expect(none.quotes).toMatchObject({ alphaVantageUsedToday: 10, alertUsedToday: 1 });
    expect(getQuote).toHaveBeenCalledTimes(1);
  });

  it('spreads the free-plan budget over the whole session (cron-job.org every 15 minutes)', async () => {
    // Calls are counted at the simulated time: counting them at the real time would put
    // them on today's quota, whichever day is being simulated.
    let simulatedNow = null;
    const getQuote = jest.fn(async (symbol) => {
      await marketQuota.recordProviderCall(simulatedNow); // what the real quote path does
      return { symbol, price: 1, source: 'live' };
    });

    const simulateDay = async (symbols, date) => {
      await PriceAlertModel.deleteMany({});
      for (const symbol of symbols) await createAlert({ symbol, target_price: 1000 });
      const fetches = [];
      let calls = 0;
      // 09:30 to 16:30 New York time (14:30-21:30 UTC in winter), every 15 minutes.
      for (let minute = 0; minute <= 7 * 60; minute += 15) {
        const now = minutesAfter(new Date(`${date}T14:30:00Z`), minute);
        simulatedNow = now;
        calls += 1;
        const result = await runScheduledAlertCheck({ now, getQuote });
        if (result.ran) fetches.push({ minute, quotes: result.symbolsChecked.length });
        else expect(['pacing', 'daily_quote_budget_used', 'trading_reserve']).toContain(result.skippedReason);
      }
      return { calls, fetches, quotes: fetches.reduce((sum, f) => sum + f.quotes, 0) };
    };

    const demo = await simulateDay(['AAPL'], '2026-12-09');
    const three = await simulateDay(['AAPL', 'MSFT', 'TSLA'], '2026-12-10');

    for (const day of [demo, three]) {
      expect(day.calls).toBe(29);
      expect(day.quotes).toBeLessThanOrEqual(10);
      expect(day.fetches[0].minute).toBe(0); // at the open
      expect(day.fetches.at(-1).minute).toBeGreaterThanOrEqual(5 * 60); // still checking in the afternoon
    }
    expect(demo.fetches).toHaveLength(10); // 1 symbol: 10 fetching runs of 1 quote
    expect(three.fetches).toHaveLength(5); // 3 symbols: 5 fetching runs of 2 quotes
  });

  it('retries undelivered notifications even outside market hours (database only)', async () => {
    const alert = await createAlert({
      status: 'triggered',
      triggered: true,
      triggeredAt: minutesAfter(OPEN, -60),
      triggeredPrice: 200,
      notificationSent: false,
      notificationAttempts: 1,
      notificationLeaseUntil: minutesAfter(OPEN, -50),
    });
    const sendAlertNotification = jest.fn().mockResolvedValue(true);
    const getQuote = quotes({});

    const result = await runScheduledAlertCheck({
      now: new Date('2026-12-09T23:00:00Z'),
      getQuote,
      sendAlertNotification,
    });

    expect(result).toMatchObject({ ran: false, skippedReason: 'after_close', retriedCount: 1, notifiedCount: 1 });
    expect(sendAlertNotification).toHaveBeenCalledTimes(1);
    expect(getQuote).not.toHaveBeenCalled();
    expect((await PriceAlertModel.findById(alert._id)).notificationSent).toBe(true);
  });
});

describe('market-data call counter', () => {
  it('counts calls per UTC day and starts again the next day', async () => {
    const day1 = new Date('2026-12-09T15:00:00Z');
    const day2 = new Date('2026-12-10T15:00:00Z');

    await Promise.all(Array.from({ length: 5 }, () => marketQuota.recordProviderCall(day1)));
    expect(await marketQuota.providerCallsToday(day1)).toBe(5);

    await marketQuota.recordProviderCall(day2);
    expect(await marketQuota.providerCallsToday(day2)).toBe(1);
    expect(await marketQuota.providerCallsToday(day1)).toBe(0); // the stored day moved on
  });
});

describe('alerts with Finnhub as the quote provider', () => {
  beforeEach(() => {
    process.env.FINNHUB_API_KEY = 'fh-test-key';
  });

  it('checks every active symbol on every run, with no daily budget and no pacing', async () => {
    process.env.ALERT_DAILY_QUOTE_BUDGET = '1'; // would stop the Alpha Vantage path at once
    const symbols = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    for (const symbol of symbols) await createAlert({ symbol, target_price: 1000 });
    const getQuote = quotes(Object.fromEntries(symbols.map((s) => [s, 1])));

    const runs = [];
    for (let run = 0; run < 3; run += 1) {
      runs.push(await runScheduledAlertCheck({ now: minutesAfter(OPEN, run * 15), getQuote }));
    }

    for (const result of runs) {
      expect(result).toMatchObject({ ran: true, skippedReason: null, quoteProvider: 'finnhub', mode: 'every_run' });
      expect([...result.symbolsChecked].sort()).toEqual(symbols);
      expect(result.skippedSymbols).toEqual([]);
    }
    expect(getQuote).toHaveBeenCalledTimes(21);
    expect(runs[0].quotes).toMatchObject({ finnhubPerMinuteLimit: 50 });
  });

  it("reports only Finnhub usage and Alpha Vantage's daily count, never the paced budget", async () => {
    await createAlert({ symbol: 'AAPL', target_price: 1000 });
    for (let i = 0; i < 3; i += 1) await marketQuota.recordProviderCall(OPEN);
    for (let i = 0; i < 4; i += 1) await marketQuota.reserveFinnhubCall(OPEN);

    const ran = await runScheduledAlertCheck({ now: OPEN, getQuote: quotes({ AAPL: 1 }) });
    const skipped = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 1), getQuote: quotes({ AAPL: 1 }) });

    for (const result of [ran, skipped]) {
      expect(result.quotes).toEqual({ finnhubUsedThisMinute: expect.any(Number), finnhubPerMinuteLimit: 50, alphaVantageUsedToday: 3 });
    }
    expect(ran.quotes.finnhubUsedThisMinute).toBe(4); // the stub quote function makes no real call
    expect(skipped.skippedReason).toBe('recent_run');
  });

  it('caps a run at ALERT_MAX_SYMBOLS_PER_RUN (default 50 in this mode)', async () => {
    for (let i = 0; i < 52; i += 1) await createAlert({ symbol: `S${i}`, target_price: 1000 });
    const getQuote = jest.fn(async (symbol) => ({ symbol, price: 1, source: 'live' }));

    const result = await runScheduledAlertCheck({ now: OPEN, getQuote });

    expect(result.symbolsChecked).toHaveLength(50);
    expect(result.skippedSymbols).toHaveLength(2);
  });

  it('still skips outside market hours and right after another run', async () => {
    await createAlert();
    const getQuote = quotes({ AAPL: 1 });

    const first = await runScheduledAlertCheck({ now: OPEN, getQuote });
    const tooSoon = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 5), getQuote });
    const closed = await runScheduledAlertCheck({ now: new Date('2026-12-12T16:00:00Z'), getQuote });

    expect(closed).toMatchObject({ skippedReason: 'weekend', quoteProvider: 'finnhub', mode: 'every_run' });
    expect(first.ran).toBe(true);
    expect(tooSoon.skippedReason).toBe('recent_run');
    expect(getQuote).toHaveBeenCalledTimes(1);
  });

  it('never fires an alert on a stale cached price', async () => {
    await createAlert({ symbol: 'AAPL', target_price: 180, direction: 'above' });
    const getQuote = jest.fn(async (symbol) => ({ symbol, price: 500, source: 'live', stale: true }));

    const result = await runScheduledAlertCheck({ now: OPEN, getQuote });

    expect(result).toMatchObject({ ran: true, triggeredCount: 0, failedSymbols: ['AAPL'] });
    expect(await PriceAlertModel.countDocuments({ status: 'active' })).toBe(1);
  });

  it('asks for quotes without the Alpha Vantage fallback, so alerts never spend its daily quota', async () => {
    await createAlert({ symbol: 'AAPL', target_price: 1000 });
    const spy = jest.spyOn(marketService, 'getQuote').mockResolvedValue({ symbol: 'AAPL', price: 1, source: 'live' });

    await runScheduledAlertCheck({ now: OPEN });

    expect(spy).toHaveBeenCalledWith('AAPL', { fallback: false, allowStale: false });
    spy.mockRestore();
  });
});

describe('Finnhub per-minute limiter', () => {
  it('allows up to the limit in a minute, refuses the rest, and starts again the next minute', async () => {
    process.env.FINNHUB_MAX_CALLS_PER_MINUTE = '5';
    const minute = new Date('2026-12-09T15:04:10Z');

    const allowed = [];
    for (let i = 0; i < 7; i += 1) allowed.push(await marketQuota.reserveFinnhubCall(minute));

    expect(allowed).toEqual([true, true, true, true, true, false, false]);
    expect(await marketQuota.finnhubCallsThisMinute(minute)).toBe(5);
    expect(await marketQuota.reserveFinnhubCall(new Date('2026-12-09T15:05:00Z'))).toBe(true);
  });

  it('never lets more than the limit through when many calls race (several instances)', async () => {
    const minute = new Date('2026-12-09T15:06:30Z');

    const results = await Promise.all(Array.from({ length: 80 }, () => marketQuota.reserveFinnhubCall(minute)));

    expect(results.filter(Boolean)).toHaveLength(50); // default limit, under Finnhub's 60
    expect(await marketQuota.finnhubCallsThisMinute(minute)).toBe(50);
  });

  it('is separate from the Alpha Vantage daily count', async () => {
    const minute = new Date('2026-12-09T15:07:00Z');
    await marketQuota.reserveFinnhubCall(minute);
    await marketQuota.reserveFinnhubCall(minute);

    expect(await marketQuota.providerCallsToday(minute)).toBe(0);
  });
});
