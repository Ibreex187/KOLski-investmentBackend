const axios = require('axios');
const { cacheSeconds, readCache, writeCache } = require('../utils/market.cache');
const { recordProviderCall, reserveFinnhubCall } = require('../utils/market.quota');

// Providers:
//  * Finnhub (free plan, 60 calls a minute) serves live quotes when FINNHUB_API_KEY is set.
//    The key goes in the X-Finnhub-Token header, never in the URL, so it cannot end up in
//    request logs.
//  * Alpha Vantage (free plan, ~25 calls a day) serves symbol search and daily history,
//    and quotes when there is no Finnhub key or a Finnhub request fails.
const BASE_URL = 'https://www.alphavantage.co/query';
const FINNHUB_QUOTE_URL = 'https://finnhub.io/api/v1/quote';
const REQUEST_TIMEOUT_MS = 8000;
const FINNHUB_TIMEOUT_MS = 5000;

// Cache (utils/market.cache.js, MongoDB): how long a copy is served without a provider call,
// and how long it is kept for use, marked stale, when the provider fails.
const DAY = 24 * 60 * 60;
const quoteFreshSeconds = () => cacheSeconds('QUOTE_CACHE_SECONDS', 60);
const QUOTE_KEEP_SECONDS = DAY;
const QUOTE_STALE_MAX_SECONDS = 15 * 60; // older quotes are never served
const searchFreshSeconds = () => cacheSeconds('SEARCH_CACHE_SECONDS', DAY);
const SEARCH_KEEP_SECONDS = 7 * DAY;
const historyFreshSeconds = () => cacheSeconds('HISTORY_CACHE_SECONDS', 6 * 60 * 60);
const HISTORY_KEEP_SECONDS = 7 * DAY;

// Evaluated per call (not at import) so tests and runtime config changes take effect.
const isTestEnv = () => process.env.NODE_ENV === 'test';
const getApiKey = () => process.env.ALPHA_VANTAGE_KEY;
const getFinnhubKey = () => String(process.env.FINNHUB_API_KEY || '').trim();

// Which provider serves live quotes: 'finnhub' when a key is set, else 'alphavantage'.
const getQuoteProvider = () => (getFinnhubKey() ? 'finnhub' : 'alphavantage');

// Fixture data is only served in the test environment, or when ALLOW_DEMO_MARKET_DATA=true
// is set explicitly (e.g. a portfolio demo without an API key). It is always labelled
// `source: 'demo'` so it can never be mistaken for a real market price.
const isDemoDataAllowed = () => isTestEnv() || process.env.ALLOW_DEMO_MARKET_DATA === 'true';

class MarketDataUnavailableError extends Error {
  constructor(message = 'Market data is temporarily unavailable', cause) {
    super(message);
    this.name = 'MarketDataUnavailableError';
    this.code = 'MARKET_DATA_UNAVAILABLE';
    this.status = 503;
    if (cause) this.cause = cause;
  }
}

function getDemoQuote(symbol) {
  return {
    symbol: String(symbol || 'AAPL').toUpperCase(),
    price: 185.42,
    changePercent: 1.25,
    change: 2.29,
    volume: 1250000,
    lastUpdated: '2026-04-07',
    source: 'demo',
    provider: 'demo',
  };
}

function getDemoSearchResults(keywords) {
  const upper = String(keywords || 'AAPL').toUpperCase();
  return [
    {
      symbol: upper === 'APPLE' ? 'AAPL' : upper,
      name: 'Apple Inc.',
      type: 'Equity',
      region: 'United States',
      source: 'demo',
    }
  ];
}

function getDemoHistory(symbol) {
  const upper = String(symbol || 'AAPL').toUpperCase();
  return [
    { date: '2026-04-07', close: 185.42, volume: 1250000, symbol: upper, source: 'demo' },
    { date: '2026-04-06', close: 183.11, volume: 1180000, symbol: upper, source: 'demo' },
    { date: '2026-04-05', close: 181.87, volume: 1100000, symbol: upper, source: 'demo' },
  ];
}

// Alpha Vantage answers rate-limit/quota problems with HTTP 200 and a `Note` or
// `Information` field instead of data, so "no data in the payload" means "unavailable".
function describeProviderProblem(data) {
  return data?.Note || data?.Information || data?.['Error Message'] || null;
}

async function fetchProvider(params) {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new MarketDataUnavailableError('Market data provider is not configured');
  }

  // Every real request counts against the provider's daily quota, even one that fails.
  await recordProviderCall();
  const { data } = await axios.get(BASE_URL, {
    params: { ...params, apikey: apiKey },
    timeout: REQUEST_TIMEOUT_MS,
  });
  return data;
}

// Either serve clearly-labelled demo data (if explicitly allowed) or fail loudly.
function demoOrThrow(demoValue, error) {
  if (isDemoDataAllowed()) {
    return demoValue;
  }

  if (error instanceof MarketDataUnavailableError) {
    throw error;
  }
  throw new MarketDataUnavailableError(undefined, error);
}

// A Finnhub request that failed in a way Alpha Vantage may still answer: rate limited
// (429), server error, timeout, network error or an unexpected body. `reason` is safe to
// log: a status or error code, never the request (whose headers carry the key).
class FinnhubRequestError extends Error {
  constructor(reason) {
    super(`Finnhub request failed: ${reason}`);
    this.name = 'FinnhubRequestError';
    this.reason = reason;
  }
}

function describeFinnhubFailure(error) {
  const status = error?.response?.status;
  if (status) return `HTTP ${status}`;
  if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') return 'timeout';
  return error?.code || 'network error';
}

const toNumberOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// GET /quote. Finnhub answers an unknown symbol with zeros (c = 0 and t = 0), not an error.
async function fetchFinnhubQuote(symbol) {
  if (!(await reserveFinnhubCall())) {
    throw new MarketDataUnavailableError('Market data rate limit reached; try again in a minute');
  }

  let data;
  try {
    ({ data } = await axios.get(FINNHUB_QUOTE_URL, {
      params: { symbol },
      headers: { 'X-Finnhub-Token': getFinnhubKey() },
      timeout: FINNHUB_TIMEOUT_MS,
    }));
  } catch (error) {
    throw new FinnhubRequestError(describeFinnhubFailure(error));
  }

  if (!data || typeof data.c !== 'number') {
    throw new FinnhubRequestError('unexpected response');
  }
  if (data.c === 0 && !data.t) {
    throw new MarketDataUnavailableError(`No quote available for ${symbol}`);
  }
  if (!(data.c > 0)) {
    throw new FinnhubRequestError('invalid price');
  }

  return {
    symbol,
    price: data.c,
    previousClose: toNumberOrNull(data.pc),
    change: toNumberOrNull(data.d),
    changePercent: toNumberOrNull(data.dp),
    volume: null,
    lastUpdated: data.t ? new Date(data.t * 1000).toISOString().slice(0, 10) : null,
    source: 'live',
    provider: 'finnhub',
  };
}

async function fetchAlphaVantageQuote(symbol) {
  const data = await fetchProvider({ function: 'GLOBAL_QUOTE', symbol });
  const q = data?.['Global Quote'];
  if (!q || !q['01. symbol']) {
    throw new MarketDataUnavailableError(
      describeProviderProblem(data) ? 'Market data provider limit reached' : `No quote available for ${symbol}`
    );
  }

  const price = parseFloat(q['05. price']);
  if (!Number.isFinite(price) || price <= 0) {
    throw new MarketDataUnavailableError(`Invalid quote received for ${symbol}`);
  }

  return {
    symbol: q['01. symbol'],
    price,
    changePercent: parseFloat(q['10. change percent']),
    change: parseFloat(q['09. change']),
    volume: parseInt(q['06. volume'], 10),
    lastUpdated: q['07. latest trading day'],
    source: 'live',
    provider: 'alphavantage',
  };
}

// Get the latest quote for a symbol: Finnhub when FINNHUB_API_KEY is set, else Alpha
// Vantage. If a Finnhub request fails (429, 5xx, timeout), that quote falls back to Alpha
// Vantage unless options.fallback is false (the alert check passes false so it can never
// spend Alpha Vantage's small daily quota). An unknown symbol or our own per-minute limit
// does not fall back.
//
// Every quote carries cache ('hit' or 'miss'), stale and fetchedAt. A copy under
// QUOTE_CACHE_SECONDS old is served without a provider call. If both providers fail, a copy
// up to 15 minutes old is served with stale: true, unless options.allowStale is false.
// Trades and alerts never act on a stale quote.
async function getQuote(symbol, options = {}) {
  const normalizedSymbol = String(symbol || '').toUpperCase();
  const allowFallback = options.fallback !== false;
  const allowStale = options.allowStale !== false;

  if (isTestEnv()) {
    return getDemoQuote(normalizedSymbol);
  }

  const cacheKey = `quote:${normalizedSymbol}`;
  const now = new Date();
  const cached = await readCache(cacheKey, quoteFreshSeconds(), now);
  if (cached?.fresh) {
    return { ...cached.value, cache: 'hit', stale: false, fetchedAt: cached.fetchedAt };
  }

  try {
    let result = null;
    if (getQuoteProvider() === 'finnhub') {
      try {
        result = await fetchFinnhubQuote(normalizedSymbol);
      } catch (error) {
        if (!(error instanceof FinnhubRequestError)) throw error;
        if (!allowFallback) throw new MarketDataUnavailableError(undefined, error);
        console.warn(`Finnhub quote for ${normalizedSymbol} failed (${error.reason}); using Alpha Vantage`);
      }
    }

    if (!result) {
      result = await fetchAlphaVantageQuote(normalizedSymbol);
    }

    await writeCache(cacheKey, result, QUOTE_KEEP_SECONDS, now);
    return { ...result, cache: 'miss', stale: false, fetchedAt: now };
  } catch (err) {
    if (allowStale && cached && cached.ageSeconds < QUOTE_STALE_MAX_SECONDS) {
      console.warn(`Quote for ${normalizedSymbol} unavailable (${err.message}); serving the copy from ${new Date(cached.fetchedAt).toISOString()}`);
      return { ...cached.value, cache: 'hit', stale: true, fetchedAt: cached.fetchedAt };
    }
    return demoOrThrow(getDemoQuote(normalizedSymbol), err);
  }
}

// Alpha Vantage's matches, every region, as { results, cache, stale, fetchedAt }. Cached
// unfiltered per normalised query (trimmed, lower case, single spaces) for
// SEARCH_CACHE_SECONDS; if the provider fails, a copy up to 7 days old is served stale.
async function searchAllListings(keywords) {
  const trimmedKeywords = String(keywords || '').trim().replace(/\s+/g, ' ');

  if (isTestEnv()) {
    return { results: getDemoSearchResults(trimmedKeywords), cache: 'miss', stale: false, fetchedAt: null };
  }

  const cacheKey = `search:${trimmedKeywords.toLowerCase()}`;
  const now = new Date();
  const cached = await readCache(cacheKey, searchFreshSeconds(), now);
  if (cached?.fresh) {
    return { results: cached.value, cache: 'hit', stale: false, fetchedAt: cached.fetchedAt };
  }

  try {
    const data = await fetchProvider({ function: 'SYMBOL_SEARCH', keywords: trimmedKeywords });
    if (!Array.isArray(data?.bestMatches)) {
      throw new MarketDataUnavailableError(
        describeProviderProblem(data) ? 'Market data provider limit reached' : undefined
      );
    }

    const results = data.bestMatches.map((m) => ({
      symbol: m['1. symbol'],
      name: m['2. name'],
      type: m['3. type'],
      region: m['4. region'],
    }));

    // An empty list is a legitimate answer ("no such symbol"), not an outage; it is not
    // cached, so a symbol listed later is found.
    if (results.length) {
      await writeCache(cacheKey, results, SEARCH_KEEP_SECONDS, now);
    }
    return { results, cache: 'miss', stale: false, fetchedAt: now };
  } catch (err) {
    if (cached) {
      console.warn(`Search for "${trimmedKeywords}" unavailable (${err.message}); serving the copy from ${new Date(cached.fetchedAt).toISOString()}`);
      return { results: cached.value, cache: 'hit', stale: true, fetchedAt: cached.fetchedAt };
    }
    return { results: demoOrThrow(getDemoSearchResults(trimmedKeywords), err), cache: 'miss', stale: false, fetchedAt: null };
  }
}

// Finnhub's free plan only prices US listings, so search offers only US common stock and
// ETFs (Alpha Vantage's "4. region" and "3. type"), in Alpha Vantage's order. Filtered on
// every read, so cached entries are filtered too.
const SEARCHABLE_TYPES = new Set(['equity', 'etf']);
const isSearchableListing = (item) => item?.region === 'United States'
  && SEARCHABLE_TYPES.has(String(item?.type || '').toLowerCase());

async function searchSymbolWithMeta(keywords) {
  const found = await searchAllListings(keywords);
  return { ...found, results: found.results.filter(isSearchableListing) };
}

async function searchSymbol(keywords) {
  return (await searchSymbolWithMeta(keywords)).results;
}

// Daily history (Alpha Vantage TIME_SERIES_DAILY) changes once a day: cached for
// HISTORY_CACHE_SECONDS (default 6 hours); if the provider fails, the last copy (up to 7
// days old) is served with stale: true instead of an error.
// Returns { history, cache, stale, fetchedAt }.
async function getHistoricalDataWithMeta(symbol) {
  const normalizedSymbol = String(symbol || '').toUpperCase();

  if (isTestEnv()) {
    return { history: getDemoHistory(normalizedSymbol), cache: 'miss', stale: false, fetchedAt: null };
  }

  const cacheKey = `history:${normalizedSymbol}`;
  const now = new Date();
  const cached = await readCache(cacheKey, historyFreshSeconds(), now);
  if (cached?.fresh) {
    return { history: cached.value, cache: 'hit', stale: false, fetchedAt: cached.fetchedAt };
  }

  try {
    const data = await fetchProvider({ function: 'TIME_SERIES_DAILY', symbol: normalizedSymbol, outputsize: 'compact' });
    const series = data?.['Time Series (Daily)'];

    if (!series || typeof series !== 'object') {
      throw new MarketDataUnavailableError(
        describeProviderProblem(data) ? 'Market data provider limit reached' : `No history available for ${normalizedSymbol}`
      );
    }

    const history = Object.entries(series).map(([date, values]) => ({
      date,
      close: parseFloat(values['4. close']),
      volume: parseInt(values['5. volume'], 10),
      symbol: normalizedSymbol,
    }));

    await writeCache(cacheKey, history, HISTORY_KEEP_SECONDS, now);
    return { history, cache: 'miss', stale: false, fetchedAt: now };
  } catch (err) {
    if (cached) {
      console.warn(`History for ${normalizedSymbol} unavailable (${err.message}); serving the copy from ${new Date(cached.fetchedAt).toISOString()}`);
      return { history: cached.value, cache: 'hit', stale: true, fetchedAt: cached.fetchedAt };
    }
    return { history: demoOrThrow(getDemoHistory(normalizedSymbol), err), cache: 'miss', stale: false, fetchedAt: null };
  }
}

// True when fresh daily history for the symbol is cached, so getHistoricalDataWithMeta
// would answer without calling the provider. Lets callers count calls before making them.
async function hasFreshHistory(symbol) {
  if (isTestEnv()) return true;
  const cached = await readCache(`history:${String(symbol || '').toUpperCase()}`, historyFreshSeconds());
  return Boolean(cached?.fresh);
}

async function getHistoricalData(symbol) {
  return (await getHistoricalDataWithMeta(symbol)).history;
}

module.exports = {
  hasFreshHistory,
  getQuote,
  getQuoteProvider,
  searchSymbol,
  searchSymbolWithMeta,
  getHistoricalData,
  getHistoricalDataWithMeta,
  MarketDataUnavailableError,
};
