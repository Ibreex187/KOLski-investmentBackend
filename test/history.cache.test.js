// Daily history cache (MongoDB) and the stale fallback, against an in-memory MongoDB with
// the provider mocked. NODE_ENV is "production" because the test environment serves
// fixture history.

jest.mock('axios', () => ({ get: jest.fn() }));
jest.mock('../utils/redis', () => ({
  safeGet: jest.fn().mockResolvedValue(null),
  safeSet: jest.fn().mockResolvedValue(undefined),
}));

const axios = require('axios');
const { startMemoryMongo, stopMemoryMongo } = require('./helpers/memory.mongo');
const MarketCacheModel = require('../models/market.cache.model');
const JobStateModel = require('../models/job.state.model');
const {
  getHistoricalData,
  getHistoricalDataWithMeta,
  MarketDataUnavailableError,
} = require('../services/market.service');

jest.setTimeout(120000);

const series = {
  'Time Series (Daily)': {
    '2026-12-08': { '4. close': '600.10', '5. volume': '1000' },
    '2026-12-07': { '4. close': '598.00', '5. volume': '900' },
  },
};
const limitReached = { Information: 'Thank you for using Alpha Vantage! ... rate limit ...' };

const originalEnv = { ...process.env };
let warn;

beforeAll(async () => {
  await startMemoryMongo();
  await MarketCacheModel.init();
});

afterAll(async () => {
  process.env = originalEnv;
  await stopMemoryMongo();
});

beforeEach(async () => {
  process.env.NODE_ENV = 'production';
  process.env.ALPHA_VANTAGE_KEY = 'av-test-key';
  delete process.env.HISTORY_CACHE_SECONDS;
  delete process.env.ALLOW_DEMO_MARKET_DATA;
  axios.get.mockReset();
  await MarketCacheModel.deleteMany({});
  await JobStateModel.deleteMany({});
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

const ageCache = (symbol, seconds) => MarketCacheModel.updateOne(
  { _id: `history:${symbol}` },
  { $set: { fetchedAt: new Date(Date.now() - seconds * 1000) } }
);

describe('history cache', () => {
  it('fetches once, then serves the cached copy for 6 hours by default', async () => {
    axios.get.mockResolvedValue({ data: series });

    const first = await getHistoricalDataWithMeta('spy');
    await ageCache('SPY', 5 * 60 * 60); // 5 hours old: still fresh
    const second = await getHistoricalDataWithMeta('SPY');

    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ stale: false });
    expect(second.stale).toBe(false);
    expect(second.history).toEqual(first.history);
    expect(second.history[0]).toMatchObject({ date: '2026-12-08', close: 600.1, symbol: 'SPY' });
  });

  it('fetches again once the copy is older than HISTORY_CACHE_SECONDS', async () => {
    process.env.HISTORY_CACHE_SECONDS = '60';
    axios.get.mockResolvedValue({ data: series });

    await getHistoricalData('SPY');
    await ageCache('SPY', 61);
    await getHistoricalData('SPY');

    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('serves the expired copy with stale: true when the provider fails', async () => {
    axios.get.mockResolvedValueOnce({ data: series });
    await getHistoricalData('SPY');
    await ageCache('SPY', 7 * 60 * 60); // past the 6-hour window

    axios.get.mockResolvedValueOnce({ data: limitReached });
    const result = await getHistoricalDataWithMeta('SPY');

    expect(result.stale).toBe(true);
    expect(result.history).toHaveLength(2);
    expect(result.fetchedAt).toBeInstanceOf(Date);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('History for SPY unavailable'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('av-test-key');
  });

  it('also falls back to the stale copy on a network error', async () => {
    axios.get.mockResolvedValueOnce({ data: series });
    await getHistoricalData('AAPL');
    await ageCache('AAPL', 8 * 60 * 60);

    axios.get.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));

    await expect(getHistoricalDataWithMeta('AAPL')).resolves.toMatchObject({ stale: true });
  });

  it('still answers 503 when the provider fails and nothing is cached', async () => {
    axios.get.mockResolvedValue({ data: limitReached });

    await expect(getHistoricalData('MSFT')).rejects.toBeInstanceOf(MarketDataUnavailableError);
  });

  it('keeps old copies for 7 days and lets MongoDB purge them after that (TTL index)', async () => {
    axios.get.mockResolvedValue({ data: series });
    await getHistoricalData('SPY');

    const doc = await MarketCacheModel.findById('history:SPY').lean();
    const keptForDays = (doc.purgeAt - doc.fetchedAt) / (24 * 60 * 60 * 1000);
    const indexes = await MarketCacheModel.collection.indexes();

    expect(keptForDays).toBeCloseTo(7);
    expect(indexes).toContainEqual(expect.objectContaining({ key: { purgeAt: 1 }, expireAfterSeconds: 0 }));
  });
});

describe('GET /market/history response', () => {
  it('puts stale and fetchedAt beside the unchanged data array', async () => {
    axios.get.mockResolvedValueOnce({ data: series });
    await getHistoricalData('SPY');
    await ageCache('SPY', 7 * 60 * 60);
    axios.get.mockResolvedValueOnce({ data: limitReached });

    // The controller decides "test env" at load time, so load it again as production,
    // sharing this file's service (and so its connected mongoose).
    const service = require('../services/market.service');
    let controller;
    jest.isolateModules(() => {
      jest.doMock('../services/market.service', () => service);
      controller = require('../controllers/market.controller');
    });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await controller.fetchHistoricalData({ params: { symbol: 'spy' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body).toMatchObject({ success: true, stale: true });
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data).toHaveLength(2);
  });
});
