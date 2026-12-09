// The MongoDB market cache (utils/market.cache.js) and how quotes and search use it,
// against an in-memory MongoDB with HTTP mocked. NODE_ENV is "production" because the test
// environment serves fixture data.

jest.mock('axios', () => ({ get: jest.fn() }));

const axios = require('axios');
const { startMemoryMongo, stopMemoryMongo } = require('./helpers/memory.mongo');
const MarketCacheModel = require('../models/market.cache.model');
const JobStateModel = require('../models/job.state.model');
const { cacheSeconds, readCache, writeCache } = require('../utils/market.cache');
const {
  getQuote,
  searchSymbolWithMeta,
  MarketDataUnavailableError,
} = require('../services/market.service');

jest.setTimeout(120000);

const FINNHUB_URL = 'https://finnhub.io/api/v1/quote';
const finnhubBody = { c: 190.5, d: 1.5, dp: 0.79, pc: 189, t: 1765296000 };
const searchBody = { bestMatches: [{ '1. symbol': 'AAPL', '2. name': 'Apple Inc', '3. type': 'Equity', '4. region': 'United States' }] };
const limitReached = { Information: 'rate limit' };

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
  process.env.FINNHUB_API_KEY = 'fh-test-key';
  for (const name of ['QUOTE_CACHE_SECONDS', 'SEARCH_CACHE_SECONDS', 'ALLOW_DEMO_MARKET_DATA']) delete process.env[name];
  axios.get.mockReset();
  await MarketCacheModel.deleteMany({});
  await JobStateModel.deleteMany({});
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => warn.mockRestore());

const ageCache = (key, seconds) => MarketCacheModel.updateOne(
  { _id: key },
  { $set: { fetchedAt: new Date(Date.now() - seconds * 1000) } }
);
const finnhubCalls = () => axios.get.mock.calls.filter(([url]) => url === FINNHUB_URL).length;

describe('cache helper', () => {
  it('reads back what it wrote, with its age, freshness and purge time', async () => {
    const now = new Date('2026-12-09T15:00:00Z');
    await writeCache('k', { a: 1 }, 3600, now);

    const at30s = await readCache('k', 60, new Date(now.getTime() + 30 * 1000));
    const at90s = await readCache('k', 60, new Date(now.getTime() + 90 * 1000));
    const doc = await MarketCacheModel.findById('k').lean();

    expect(at30s).toMatchObject({ value: { a: 1 }, ageSeconds: 30, fresh: true });
    expect(at90s).toMatchObject({ value: { a: 1 }, ageSeconds: 90, fresh: false });
    expect(doc.purgeAt.getTime() - doc.fetchedAt.getTime()).toBe(3600 * 1000);
    expect(await readCache('missing', 60)).toBeNull();
  });

  it('overwrites an entry in place', async () => {
    await writeCache('k', 1, 60);
    await writeCache('k', 2, 60);

    expect(await MarketCacheModel.countDocuments({ _id: 'k' })).toBe(1);
    expect((await readCache('k', 60)).value).toBe(2);
  });

  it('takes durations from the environment, ignoring invalid values', () => {
    process.env.X_CACHE = '120';
    expect(cacheSeconds('X_CACHE', 5)).toBe(120);
    process.env.X_CACHE = 'soon';
    expect(cacheSeconds('X_CACHE', 5)).toBe(5);
    process.env.X_CACHE = '-1';
    expect(cacheSeconds('X_CACHE', 5)).toBe(5);
    delete process.env.X_CACHE;
    expect(cacheSeconds('X_CACHE', 5)).toBe(5);
  });
});

describe('quote cache', () => {
  it('serves a quote for 60 seconds without a second Finnhub call, then fetches again', async () => {
    axios.get.mockResolvedValue({ data: finnhubBody });

    const first = await getQuote('aapl');
    const second = await getQuote('AAPL');
    await ageCache('quote:AAPL', 61);
    const third = await getQuote('AAPL');

    expect(first).toMatchObject({ price: 190.5, provider: 'finnhub', cache: 'miss', stale: false });
    expect(second).toMatchObject({ price: 190.5, provider: 'finnhub', cache: 'hit', stale: false });
    expect(third.cache).toBe('miss');
    expect(finnhubCalls()).toBe(2);
  });

  it('respects QUOTE_CACHE_SECONDS and keeps copies for a day', async () => {
    process.env.QUOTE_CACHE_SECONDS = '300';
    axios.get.mockResolvedValue({ data: finnhubBody });

    await getQuote('AAPL');
    const doc = await MarketCacheModel.findById('quote:AAPL').lean();
    await ageCache('quote:AAPL', 200);
    const cached = await getQuote('AAPL');

    expect(cached.cache).toBe('hit');
    expect(finnhubCalls()).toBe(1);
    expect(doc.purgeAt - doc.fetchedAt).toBe(24 * 60 * 60 * 1000);
  });

  // Finnhub answers 500 and the Alpha Vantage fallback is rate limited.
  const bothProvidersDown = () => axios.get.mockImplementation(async (url) => {
    if (url === FINNHUB_URL) throw Object.assign(new Error('boom'), { response: { status: 500 } });
    return { data: limitReached };
  });

  it('serves a copy under 15 minutes old with stale: true when both providers fail', async () => {
    axios.get.mockResolvedValue({ data: finnhubBody });
    await getQuote('AAPL');
    await ageCache('quote:AAPL', 10 * 60);
    bothProvidersDown();

    const quote = await getQuote('AAPL');

    expect(quote).toMatchObject({ price: 190.5, cache: 'hit', stale: true });
    expect(new Date(quote.fetchedAt).getTime()).toBeLessThan(Date.now() - 9 * 60 * 1000);
  });

  it('answers 503 rather than serve a copy 15 minutes old or more', async () => {
    axios.get.mockResolvedValue({ data: finnhubBody });
    await getQuote('AAPL');
    await ageCache('quote:AAPL', 15 * 60);
    bothProvidersDown();

    await expect(getQuote('AAPL')).rejects.toBeInstanceOf(MarketDataUnavailableError);
  });

  it('never serves a stale copy when the caller passes allowStale: false (trades, alerts)', async () => {
    axios.get.mockResolvedValue({ data: finnhubBody });
    await getQuote('AAPL');
    await ageCache('quote:AAPL', 2 * 60);
    bothProvidersDown();

    await expect(getQuote('AAPL', { allowStale: false })).rejects.toBeInstanceOf(MarketDataUnavailableError);
  });
});

describe('search cache', () => {
  it('caches per normalised query for 24 hours', async () => {
    axios.get.mockResolvedValue({ data: searchBody });

    const first = await searchSymbolWithMeta('Apple  Inc');
    const second = await searchSymbolWithMeta('  apple inc ');
    await ageCache('search:apple inc', 23 * 60 * 60);
    const third = await searchSymbolWithMeta('APPLE INC');

    expect(first).toMatchObject({ cache: 'miss', stale: false });
    expect(second).toMatchObject({ cache: 'hit', stale: false });
    expect(third.cache).toBe('hit');
    expect(second.results).toEqual(first.results);
    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  it('fetches again after SEARCH_CACHE_SECONDS, keeps copies 7 days, and serves one stale on failure', async () => {
    process.env.SEARCH_CACHE_SECONDS = '60';
    axios.get.mockResolvedValueOnce({ data: searchBody });
    await searchSymbolWithMeta('apple');
    const doc = await MarketCacheModel.findById('search:apple').lean();
    await ageCache('search:apple', 61);

    axios.get.mockResolvedValueOnce({ data: limitReached });
    const result = await searchSymbolWithMeta('apple');

    expect(doc.purgeAt - doc.fetchedAt).toBe(7 * 24 * 60 * 60 * 1000);
    expect(axios.get).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ cache: 'hit', stale: true });
    expect(result.results[0].symbol).toBe('AAPL');
  });

  it('does not cache an empty result', async () => {
    axios.get.mockResolvedValue({ data: { bestMatches: [] } });

    await searchSymbolWithMeta('zzzz');

    expect(await MarketCacheModel.countDocuments()).toBe(0);
  });
});

describe('US-only search', () => {
  const match = (symbol, name, type, region) => ({ '1. symbol': symbol, '2. name': name, '3. type': type, '4. region': region });
  const microsoftBody = {
    bestMatches: [
      match('MSF0.FRK', 'Microsoft Corporation', 'Equity', 'Frankfurt'),
      match('MSFT', 'Microsoft Corporation', 'Equity', 'United States'),
      match('MSFT34.SAO', 'Microsoft Corporation', 'Equity', 'Brazil/Sao Paolo'),
      match('MSFTX', 'Some Microsoft Fund', 'Mutual Fund', 'United States'),
      match('MSFU', 'Direxion Daily MSFT Bull 2X ETF', 'ETF', 'United States'),
    ],
  };
  const foreignBody = {
    bestMatches: [
      match('MSF0.FRK', 'Microsoft Corporation', 'Equity', 'Frankfurt'),
      match('MSFT.LON', 'Microsoft Corporation', 'Equity', 'United Kingdom'),
    ],
  };

  // The controller decides "test env" at load time, so load it as production, sharing
  // this file's service (and its connected mongoose).
  const loadController = () => {
    const service = require('../services/market.service');
    let controller;
    jest.isolateModules(() => {
      jest.doMock('../services/market.service', () => service);
      controller = require('../controllers/market.controller');
    });
    return controller;
  };
  const callSearch = async (q) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await loadController().fetchSearch({ query: { q } }, res);
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
  };

  it('keeps only US common stock and ETFs, in Alpha Vantage order', async () => {
    axios.get.mockResolvedValue({ data: microsoftBody });

    const { status, body } = await callSearch('microsoft');

    expect(status).toBe(200);
    expect(body.data.map((r) => r.symbol)).toEqual(['MSFT', 'MSFU']);
  });

  it('answers 404 "No results found" when every match is outside the US', async () => {
    axios.get.mockResolvedValue({ data: foreignBody });

    const { status, body } = await callSearch('microsoft');

    expect(status).toBe(404);
    expect(body).toMatchObject({ success: false, error: 'No results found' });
  });

  it('filters entries that were cached before the filter existed', async () => {
    await writeCache('search:microsoft', [
      { symbol: 'MSF0.FRK', name: 'Microsoft Corporation', type: 'Equity', region: 'Frankfurt' },
      { symbol: 'MSFT', name: 'Microsoft Corporation', type: 'Equity', region: 'United States' },
    ], 3600);

    const result = await searchSymbolWithMeta('microsoft');

    expect(axios.get).not.toHaveBeenCalled();
    expect(result.cache).toBe('hit');
    expect(result.results.map((r) => r.symbol)).toEqual(['MSFT']);
  });
});
