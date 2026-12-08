// Request values that reach MongoDB filters must be plain values: query operators such as
// ?type[$ne]=x, repeated parameters, and object-valued body references are rejected with 400.

jest.mock('../utils/mailer', () => ({
  sendWelcomeEmail: jest.fn().mockResolvedValue(null),
  sendVerificationEmail: jest.fn().mockResolvedValue(null),
  sendOtpEmail: jest.fn().mockResolvedValue(null),
  sendNotificationEmail: jest.fn().mockResolvedValue(null),
}));

const {
  startMemoryMongo,
  stopMemoryMongo,
  resetCollections,
} = require('./helpers/memory.mongo');

const UserModel = require('../models/user.model');
const SessionModel = require('../models/session.model');
const portfolioService = require('../services/portfolio.service');

jest.setTimeout(120000);

let app;
let request;
let token;
let userId;

beforeAll(async () => {
  await startMemoryMongo();
  await UserModel.init();
  request = require('supertest');
  app = require('../app');
});

afterAll(async () => {
  await stopMemoryMongo();
});

beforeEach(async () => {
  await resetCollections();
  await Promise.all([UserModel.deleteMany({}), SessionModel.deleteMany({})]);
  const user = await UserModel.create({
    name: 'Query User',
    username: 'queryuser',
    email: 'query.user@example.com',
    password: 'password123',
    isVerified: true,
  });
  userId = user._id;
  const login = await request(app)
    .post('/api/v1/login')
    .send({ email: 'query.user@example.com', password: 'password123' })
    .expect(200);
  token = login.body.token;
});

const get = (path) => request(app).get(path).set('Authorization', `Bearer ${token}`);

describe('query parameters', () => {
  it('rejects ?type[$ne]=x on the transaction list with 400', async () => {
    const res = await get('/api/v1/portfolio/transactions?type[$ne]=x');

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      success: false,
      message: 'Validation failed',
      errors: [{ field: 'type', message: 'type must be a single query value' }],
    });
  });

  it.each([
    ['an operator on symbol', '/api/v1/portfolio/transactions?symbol[$regex]=.*'],
    ['a repeated parameter', '/api/v1/portfolio/transactions?type=buy&type=sell'],
    ['an operator on the CSV export', '/api/v1/portfolio/transactions/export?type[$ne]=x'],
    ['an operator on a date range', '/api/v1/notifications?startDate[$gt]=2020-01-01'],
    ['an operator on paging', '/api/v1/portfolio/transactions?page[$gt]=0'],
  ])('rejects %s with 400', async (_label, path) => {
    const res = await get(path);

    expect(res.statusCode).toBe(400);
    expect(res.body.errors[0].field).toEqual(expect.any(String));
  });

  it('still accepts plain values', async () => {
    const res = await get('/api/v1/portfolio/transactions?type=buy&symbol=AAPL&page=1&limit=10');

    expect(res.statusCode).toBe(200);
    expect(res.body.filters).toMatchObject({ type: 'buy', symbol: 'AAPL' });
  });
});

describe('request body', () => {
  it.each(['reference_id', 'client_request_id'])(
    'rejects an object %s on a trade before anything runs',
    async (field) => {
      const buy = jest.spyOn(portfolioService, 'buyStock');

      const res = await request(app)
        .post('/api/v1/portfolio/buy')
        .set('Authorization', `Bearer ${token}`)
        .send({ symbol: 'AAPL', shares: 1, [field]: { $ne: null } });

      expect(res.statusCode).toBe(400);
      expect(res.body.errors).toEqual([{ field, message: `${field} must be a single text value` }]);
      expect(buy).not.toHaveBeenCalled();
      buy.mockRestore();
    }
  );
});

describe('service-level guard (defence in depth)', () => {
  it('refuses an operator object in the transaction filter even if a caller passes one', async () => {
    await expect(
      portfolioService.getTransactionReport(userId, { type: { $ne: 'x' } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      portfolioService.getTransactionReport(userId, { symbol: ['A', 'B'] })
    ).rejects.toMatchObject({ status: 400 });
  });
});
