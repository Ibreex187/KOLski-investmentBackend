// GET /portfolio/analytics fetches every holding's quote at once, and one failing quote
// only affects that holding (valued at its average price).

const USER_ID = '507f1f77bcf86cd799439011';

jest.mock('../middleware/auth.middleware.js', () => (req, res, next) => {
  req.user = { _id: USER_ID, email: 'test@example.com' };
  next();
});

jest.mock('../services/market.service', () => {
  const actual = jest.requireActual('../services/market.service');
  return { ...actual, getQuote: jest.fn(), getHistoricalData: jest.fn().mockResolvedValue([]) };
});

const request = require('supertest');
const mongoose = require('mongoose');
const marketService = require('../services/market.service');
const HoldingModel = require('../models/holding.model');
const { startMemoryMongo, stopMemoryMongo, resetCollections, createPortfolio } = require('./helpers/memory.mongo');

jest.setTimeout(120000);

// app.js turns mongoose command buffering off, so load it only once connected.
let app;
beforeAll(async () => {
  await startMemoryMongo();
  app = require('../app');
});
afterAll(async () => { await stopMemoryMongo(); });

beforeEach(async () => {
  await resetCollections();
  const { portfolio } = await createPortfolio({ cash: 100, userId: new mongoose.Types.ObjectId(USER_ID) });
  await HoldingModel.create([
    { portfolio_id: portfolio._id, symbol: 'AAPL', name: 'Apple', shares: 2, average_price: 100 },
    { portfolio_id: portfolio._id, symbol: 'MSFT', name: 'Microsoft', shares: 1, average_price: 300 },
    { portfolio_id: portfolio._id, symbol: 'NVDA', name: 'Nvidia', shares: 4, average_price: 50 },
  ]);
  marketService.getQuote.mockReset();
});

it('requests all quotes before any answers, and keeps the rest when one fails', async () => {
  const pending = [];
  marketService.getQuote.mockImplementation((symbol) => new Promise((resolve, reject) => {
    pending.push({ symbol, resolve, reject });
    // Answer only once every quote has been requested: a one-by-one loop would hang here.
    if (pending.length === 3) {
      pending.forEach((p) => {
        if (p.symbol === 'MSFT') p.reject(new marketService.MarketDataUnavailableError());
        else p.resolve({ symbol: p.symbol, price: p.symbol === 'AAPL' ? 150 : 60 });
      });
    }
  }));

  const res = await request(app).get('/api/v1/portfolio/analytics');

  expect(res.statusCode).toBe(200);
  expect(marketService.getQuote).toHaveBeenCalledTimes(3);
  const bySymbol = Object.fromEntries(res.body.data.holdings.map((h) => [h.symbol, h]));
  expect(bySymbol.AAPL).toMatchObject({ live_price: 150, market_value: 300 });
  expect(bySymbol.MSFT).toMatchObject({ live_price: 300, market_value: 300, unrealized_pnl: 0 });
  expect(bySymbol.NVDA).toMatchObject({ live_price: 60, market_value: 240 });
  expect(res.body.data.total_value).toBe(100 + 300 + 300 + 240);
});
