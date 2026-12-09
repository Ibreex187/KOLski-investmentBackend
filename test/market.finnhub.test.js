// Quote provider selection and the Finnhub client, with HTTP mocked (no real calls).
// NODE_ENV is flipped to "production" because the test environment serves fixture quotes.

jest.mock('axios', () => ({ get: jest.fn() }));
jest.mock('../utils/market.cache', () => ({
  ...jest.requireActual('../utils/market.cache'),
  readCache: jest.fn().mockResolvedValue(null),
  writeCache: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/market.quota', () => ({
  recordProviderCall: jest.fn().mockResolvedValue(undefined),
  reserveFinnhubCall: jest.fn().mockResolvedValue(true),
}));

const axios = require('axios');
const marketQuota = require('../utils/market.quota');
const { getQuote, getQuoteProvider, MarketDataUnavailableError } = require('../services/market.service');

const FINNHUB_KEY = 'fh-secret-key-123';
const AV_KEY = 'av-secret-key-456';
const FINNHUB_URL = 'https://finnhub.io/api/v1/quote';
const AV_URL = 'https://www.alphavantage.co/query';

const finnhubBody = { c: 190.5, d: 1.5, dp: 0.794, h: 191, l: 188, o: 189, pc: 189, t: 1765296000 };
const alphaVantageBody = {
  'Global Quote': {
    '01. symbol': 'AAPL',
    '05. price': '190.1200',
    '06. volume': '1000',
    '07. latest trading day': '2026-12-08',
    '09. change': '1.10',
    '10. change percent': '0.58%',
  },
};

// Answers by URL, so a test can make Finnhub fail and Alpha Vantage succeed.
function respond({ finnhub, alphaVantage = alphaVantageBody }) {
  axios.get.mockImplementation(async (url) => {
    if (url === FINNHUB_URL) {
      if (finnhub instanceof Error) throw finnhub;
      return { data: finnhub };
    }
    if (url === AV_URL) return { data: alphaVantage };
    throw new Error(`unexpected url ${url}`);
  });
}

const httpError = (status) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status },
  config: { headers: { 'X-Finnhub-Token': FINNHUB_KEY } },
});

const urlsCalled = () => axios.get.mock.calls.map(([url]) => url);

describe('quote provider', () => {
  const originalEnv = { ...process.env };
  let logs;

  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    process.env.ALPHA_VANTAGE_KEY = AV_KEY;
    delete process.env.FINNHUB_API_KEY;
    delete process.env.ALLOW_DEMO_MARKET_DATA;
    axios.get.mockReset();
    marketQuota.reserveFinnhubCall.mockReset().mockResolvedValue(true);
    marketQuota.recordProviderCall.mockClear();
    logs = ['log', 'info', 'warn', 'error'].map((level) => jest.spyOn(console, level).mockImplementation(() => {}));
  });

  afterEach(() => {
    logs.forEach((spy) => spy.mockRestore());
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const everythingLogged = () => JSON.stringify(logs.flatMap((spy) => spy.mock.calls));

  it('uses Alpha Vantage when FINNHUB_API_KEY is not set', async () => {
    respond({});

    const quote = await getQuote('aapl');

    expect(getQuoteProvider()).toBe('alphavantage');
    expect(urlsCalled()).toEqual([AV_URL]);
    expect(quote).toMatchObject({ symbol: 'AAPL', price: 190.12, provider: 'alphavantage', source: 'live' });
    expect(marketQuota.recordProviderCall).toHaveBeenCalledTimes(1); // counted against the daily quota
  });

  it('uses Finnhub when FINNHUB_API_KEY is set, and maps its fields', async () => {
    process.env.FINNHUB_API_KEY = FINNHUB_KEY;
    respond({ finnhub: finnhubBody });

    const quote = await getQuote('aapl');

    expect(getQuoteProvider()).toBe('finnhub');
    expect(urlsCalled()).toEqual([FINNHUB_URL]);
    expect(quote).toEqual({
      symbol: 'AAPL',
      price: 190.5,
      previousClose: 189,
      change: 1.5,
      changePercent: 0.794,
      volume: null,
      lastUpdated: '2025-12-09',
      source: 'live',
      provider: 'finnhub',
      cache: 'miss',
      stale: false,
      fetchedAt: expect.any(Date),
    });
    expect(marketQuota.recordProviderCall).not.toHaveBeenCalled(); // not an Alpha Vantage call
  });

  it('sends the key only in the X-Finnhub-Token header, never in the URL or query', async () => {
    process.env.FINNHUB_API_KEY = FINNHUB_KEY;
    respond({ finnhub: finnhubBody });

    await getQuote('AAPL');

    const [url, config] = axios.get.mock.calls[0];
    expect(url).not.toContain(FINNHUB_KEY);
    expect(config.params).toEqual({ symbol: 'AAPL' });
    expect(JSON.stringify(config.params)).not.toContain(FINNHUB_KEY);
    expect(config.headers).toEqual({ 'X-Finnhub-Token': FINNHUB_KEY });
  });

  it('treats an all-zero answer as "symbol not found", without falling back', async () => {
    process.env.FINNHUB_API_KEY = FINNHUB_KEY;
    respond({ finnhub: { c: 0, d: null, dp: null, h: 0, l: 0, o: 0, pc: 0, t: 0 } });

    await expect(getQuote('NOPE')).rejects.toThrow('No quote available for NOPE');
    await expect(getQuote('NOPE')).rejects.toBeInstanceOf(MarketDataUnavailableError);
    expect(urlsCalled().every((url) => url === FINNHUB_URL)).toBe(true);
  });

  it.each([
    ['429 Too Many Requests', httpError(429), 'HTTP 429'],
    ['a 5xx error', httpError(502), 'HTTP 502'],
    ['a timeout', Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED' }), 'timeout'],
  ])('falls back to Alpha Vantage on %s and logs the reason, never the key', async (_, failure, reason) => {
    process.env.FINNHUB_API_KEY = FINNHUB_KEY;
    respond({ finnhub: failure });

    const quote = await getQuote('AAPL');

    expect(urlsCalled()).toEqual([FINNHUB_URL, AV_URL]);
    expect(quote.provider).toBe('alphavantage');
    expect(console.warn).toHaveBeenCalledWith(`Finnhub quote for AAPL failed (${reason}); using Alpha Vantage`);
    expect(everythingLogged()).not.toContain(FINNHUB_KEY);
    expect(everythingLogged()).not.toContain(AV_KEY);
  });

  it('does not fall back when the caller asks it not to (the alert check)', async () => {
    process.env.FINNHUB_API_KEY = FINNHUB_KEY;
    respond({ finnhub: httpError(429) });

    await expect(getQuote('AAPL', { fallback: false })).rejects.toBeInstanceOf(MarketDataUnavailableError);
    expect(urlsCalled()).toEqual([FINNHUB_URL]);
    expect(everythingLogged()).not.toContain(FINNHUB_KEY);
  });

  it('answers 503 without calling Finnhub when the per-minute limit is reached', async () => {
    process.env.FINNHUB_API_KEY = FINNHUB_KEY;
    marketQuota.reserveFinnhubCall.mockResolvedValue(false);
    respond({ finnhub: finnhubBody });

    const error = await getQuote('AAPL').catch((e) => e);

    expect(error).toBeInstanceOf(MarketDataUnavailableError);
    expect(error).toMatchObject({ status: 503, code: 'MARKET_DATA_UNAVAILABLE' });
    expect(axios.get).not.toHaveBeenCalled();
  });
});
