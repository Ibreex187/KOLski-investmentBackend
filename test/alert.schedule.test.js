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

const ENV_KEYS = ['ALERT_DAILY_QUOTE_BUDGET', 'ALERT_MAX_SYMBOLS_PER_RUN', 'ALERT_MIN_RUN_GAP_MINUTES'];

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
      quotesUsedToday: 2,
      dailyQuoteBudget: 12,
    });
    expect(result.market).toMatchObject({ open: true });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('skips a run that starts within the minimum gap of the previous one, without quotes', async () => {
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

  it('stays inside the daily quote budget, then resets on the next UTC day', async () => {
    process.env.ALERT_DAILY_QUOTE_BUDGET = '3';
    process.env.ALERT_MAX_SYMBOLS_PER_RUN = '2';
    for (const symbol of ['A', 'B', 'C', 'D']) await createAlert({ symbol, target_price: 1000 });
    const getQuote = quotes({ A: 1, B: 1, C: 1, D: 1 });

    const first = await runScheduledAlertCheck({ now: OPEN, getQuote });
    const second = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 15), getQuote });
    const third = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 30), getQuote });
    const nextDay = await runScheduledAlertCheck({ now: minutesAfter(OPEN, 24 * 60), getQuote });

    expect(first.symbolsChecked).toHaveLength(2);
    expect(second.symbolsChecked).toHaveLength(1);
    expect(third).toMatchObject({ ran: false, skippedReason: 'daily_quote_budget_used', quotesUsedToday: 3 });
    expect(nextDay.symbolsChecked).toHaveLength(2);
    expect(nextDay.quotesUsedToday).toBe(2);
    expect(getQuote).toHaveBeenCalledTimes(5);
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
