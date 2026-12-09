// Unrealised P/L and total return, end to end: real deposits, withdrawals and trades
// through the services, then GET /portfolio, /portfolio/dashboard and /portfolio/analytics.
// Quotes are mocked; everything else runs against an in-memory MongoDB.

let mockUserId = null;

jest.mock('../middleware/auth.middleware.js', () => (req, res, next) => {
  req.user = { _id: mockUserId, email: 'returns@example.com' };
  next();
});

const mockPrices = {};
jest.mock('../services/market.service', () => {
  const actual = jest.requireActual('../services/market.service');
  return {
    ...actual,
    getQuote: jest.fn(async (symbol) => {
      if (!(symbol in mockPrices)) throw new actual.MarketDataUnavailableError();
      return { symbol, price: mockPrices[symbol], source: 'live', provider: 'finnhub' };
    }),
    getHistoricalData: jest.fn().mockResolvedValue([]),
  };
});

const request = require('supertest');
const mongoose = require('mongoose');
const depositService = require('../services/manual.deposit.service');
const withdrawalService = require('../services/manual.withdrawal.service');
const portfolioService = require('../services/portfolio.service');
const demoService = require('../services/demo.service');
const PortfolioModel = require('../models/portfolio.model');
const HoldingModel = require('../models/holding.model');
const { startMemoryMongo, stopMemoryMongo, resetCollections, createPortfolio } = require('./helpers/memory.mongo');

jest.setTimeout(120000);

let app;
beforeAll(async () => {
  await startMemoryMongo();
  app = require('../app'); // app.js turns command buffering off: load it once connected
});
afterAll(async () => { await stopMemoryMongo(); });

let keyCounter = 0;
const key = () => `returns-test-${keyCounter += 1}`;
const admin = new mongoose.Types.ObjectId();

async function deposit(userId, amount) {
  const { deposit_id: depositId } = await depositService.createManualDepositRequest(userId, {
    amount, transfer_reference: `REF-${key()}`, idempotency_key: key(),
  });
  await depositService.approveManualDeposit({ depositId, adminUserId: admin });
}

async function withdraw(userId, amount) {
  const result = await withdrawalService.createManualWithdrawalRequest(userId, {
    amount, destination_reference: `DEST-${key()}`, idempotency_key: key(),
  });
  await withdrawalService.approveManualWithdrawal({ withdrawalId: result.withdrawal_id, adminUserId: admin });
}

const quoteAt = (price) => ({ getQuote: async (symbol) => ({ symbol, price, source: 'live' }) });
const summaryOf = async () => (await request(app).get('/api/v1/portfolio').expect(200)).body.data.summary;

beforeEach(async () => {
  await resetCollections();
  Object.keys(mockPrices).forEach((symbol) => delete mockPrices[symbol]);
  const { userId } = await createPortfolio({ cash: 0 });
  mockUserId = userId;
});

it('a $5,000 deposit on its own is not a return', async () => {
  await deposit(mockUserId, 5000);

  expect(await summaryOf()).toMatchObject({
    total_value: 5000, net_deposits: 5000, total_return: 0, total_return_percent: 0, unrealized_pnl: 0,
  });
});

it('a withdrawal reduces net deposits, not the return', async () => {
  await deposit(mockUserId, 5000);
  await withdraw(mockUserId, 1200);

  expect(await summaryOf()).toMatchObject({ total_value: 3800, net_deposits: 3800, total_return: 0 });
});

it('a pending deposit counts for nothing until it is approved', async () => {
  await deposit(mockUserId, 1000);
  await depositService.createManualDepositRequest(mockUserId, {
    amount: 9000, transfer_reference: 'REF-PENDING', idempotency_key: key(),
  });

  expect(await summaryOf()).toMatchObject({ net_deposits: 1000, total_return: 0 });
});

it('a realised gain counts in total return but not in unrealised P/L', async () => {
  await deposit(mockUserId, 5000);
  await portfolioService.buyStock(mockUserId, { symbol: 'AAPL', shares: 10 }, quoteAt(100)); // cost 1000
  await portfolioService.sellStock(mockUserId, { symbol: 'AAPL', shares: 5 }, quoteAt(150)); // +250 realised
  mockPrices.AAPL = 150; // 5 shares left, cost 500, worth 750: +250 unrealised

  const summary = await summaryOf();

  expect(summary).toMatchObject({
    cash_balance: 4750,
    market_value: 750,
    total_value: 5500,
    invested: 500,
    unrealized_pnl: 250,
    unrealized_pnl_percent: 50,
    net_deposits: 5000,
    total_return: 500, // 250 realised + 250 unrealised
    total_return_percent: 10,
  });
});

it('reports the same figures on /portfolio, /dashboard and /analytics for the demo account', async () => {
  const { userId } = await demoService.resetDemoAccount();
  mockUserId = userId;
  Object.assign(mockPrices, { AAPL: 250, MSFT: 450, TSLA: 300, JPM: 260, JNJ: 160 });

  const [portfolio, dashboard, analytics] = await Promise.all([
    request(app).get('/api/v1/portfolio').expect(200),
    request(app).get('/api/v1/portfolio/dashboard').expect(200),
    request(app).get('/api/v1/portfolio/analytics').expect(200),
  ]);
  const p = portfolio.body.data.summary;
  const d = dashboard.body.data.summary;
  const a = analytics.body.data;

  expect(p.net_deposits).toBe(24500); // 20,000 + 5,000 deposited, 500 withdrawn
  for (const field of ['total_value', 'cash_balance', 'invested', 'unrealized_pnl', 'net_deposits', 'total_return', 'total_return_percent']) {
    expect(d[field]).toBe(p[field]);
    expect(a[field]).toBe(p[field]);
  }
  expect(p.total_return).toBeCloseTo(p.total_value - 24500, 2);

  // Every money and percent field, on all three, has at most 2 decimals.
  const { MONEY_KEYS } = require('../utils/figures');
  const long = [];
  const walk = (value, path, key) => {
    if (Array.isArray(value)) return value.forEach((item, i) => walk(item, `${path}[${i}]`, key));
    if (value && typeof value === 'object') return Object.entries(value).forEach(([k, v]) => walk(v, `${path}.${k}`, k));
    const figure = MONEY_KEYS.has(key) || key.endsWith('_percent');
    if (typeof value === 'number' && figure && Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) long.push(`${path}=${value}`);
  };
  walk(portfolio.body.data, 'portfolio', '');
  walk(dashboard.body.data, 'dashboard', '');
  walk(analytics.body.data, 'analytics', '');
  expect(long).toEqual([]);
  expect(d).not.toHaveProperty('profit_loss');
  expect(d).not.toHaveProperty('profit_loss_percent');
  expect(a).not.toHaveProperty('profit_loss');
});

it('never returns the retired stored valuation fields, even when old documents still hold them', async () => {
  const portfolio = await PortfolioModel.findOne({ user_id: mockUserId });
  await PortfolioModel.collection.updateOne(
    { _id: portfolio._id },
    { $set: { total_value: 1, profit_loss: 2, profit_loss_percent: 3, 'performance.unrealized_pnl': 4, 'performance.total_return_pct': 5 } }
  );
  await HoldingModel.collection.insertOne({
    portfolio_id: portfolio._id, symbol: 'AAPL', name: 'Apple', shares: 1, average_price: 100, market_value: 0,
  });
  mockPrices.AAPL = 120;

  const body = (await request(app).get('/api/v1/portfolio').expect(200)).body.data;

  for (const field of ['total_value', 'profit_loss', 'profit_loss_percent']) {
    expect(body.portfolio).not.toHaveProperty(field);
  }
  expect(body.portfolio.performance).not.toHaveProperty('unrealized_pnl');
  expect(body.portfolio.performance).not.toHaveProperty('total_return_pct');
  expect(body.holdings[0].market_value).toBe(120); // the live value, not the stored 0
});

it('gives the dashboard its holdings, recent activity, funding state and range returns', async () => {
  await deposit(mockUserId, 5000);
  await depositService.createManualDepositRequest(mockUserId, {
    amount: 100, transfer_reference: 'REF-WAITING', idempotency_key: key(),
  });
  await portfolioService.buyStock(mockUserId, { symbol: 'AAPL', shares: 10, name: 'Apple Inc.' }, quoteAt(100));
  mockPrices.AAPL = 120;

  const data = (await request(app).get('/api/v1/portfolio/dashboard').expect(200)).body.data;

  expect(data.holdings).toEqual([expect.objectContaining({
    symbol: 'AAPL', name: 'Apple Inc.', shares: 10, live_price: 120, market_value: 1200, weight_percent: 23.08,
  })]);
  expect(data.recent_transactions).toHaveLength(3);
  expect(data.recent_transactions[0]).toMatchObject({ type: 'buy', symbol: 'AAPL', total: 1000 });
  expect(data.funding).toEqual({ pending_deposits: 1 });
  expect(Object.keys(data.performance.ranges)).toEqual(['1W', '1M', '3M', '1Y', 'ALL']);
  // 5,000 deposited today and +200 on AAPL; the deposit itself is not a return.
  expect(data.summary).toMatchObject({ net_deposits: 5000, total_return: 200, total_return_percent: 4 });
});
