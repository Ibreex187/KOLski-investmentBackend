// Admin review queue lists (GET /api/v1/admin/deposits and /withdrawals): each request
// carries its requester (name, email, and whether it is the public demo account), the
// status filter narrows the list, and only admins can read them.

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
const PortfolioModel = require('../models/portfolio.model');
const depositService = require('../services/manual.deposit.service');
const withdrawalService = require('../services/manual.withdrawal.service');

jest.setTimeout(120000);

let app;
let request;
let adminToken;
let userToken;
let realUser;
let demoUser;
let keyCounter = 0;
const key = () => `admin-list-${Date.now()}-${keyCounter++}`;

async function login(email) {
  const res = await request(app).post('/api/v1/login').send({ email, password: 'password123' }).expect(200);
  return res.body.token;
}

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

  await UserModel.create({
    name: 'Admin Person',
    username: 'adminperson',
    email: 'admin.person@example.com',
    password: 'password123',
    isVerified: true,
    role: 'admin',
  });
  realUser = await UserModel.create({
    name: 'Real Investor',
    username: 'realinvestor',
    email: 'real.investor@example.com',
    password: 'password123',
    isVerified: true,
  });
  demoUser = await UserModel.create({
    name: 'Demo Investor',
    username: 'demo_investor',
    email: 'demo@kolski.app',
    password: 'password123',
    isVerified: true,
    isDemo: true,
  });
  await PortfolioModel.create([
    { user_id: realUser._id, cash_balance: 1000 },
    { user_id: demoUser._id, cash_balance: 1000 },
  ]);

  adminToken = await login('admin.person@example.com');
  userToken = await login('real.investor@example.com');
});

const asAdmin = (path) => request(app).get(path).set('Authorization', `Bearer ${adminToken}`);

describe('GET /api/v1/admin/deposits', () => {
  it('returns each request with its requester, marking the demo account', async () => {
    await depositService.createManualDepositRequest(realUser._id, {
      amount: 250, transfer_reference: 'BANK-REAL-1', idempotency_key: key(), note: 'Salary',
    });
    await depositService.createManualDepositRequest(demoUser._id, {
      amount: 75, transfer_reference: 'BANK-DEMO-1', idempotency_key: key(),
    });

    const res = await asAdmin('/api/v1/admin/deposits?status=pending').expect(200);

    expect(res.body.data.total).toBe(2);
    const byRef = Object.fromEntries(res.body.data.items.map((item) => [item.transfer_reference, item]));
    expect(byRef['BANK-REAL-1']).toMatchObject({
      amount: 250,
      status: 'pending',
      note: 'Salary',
      user: { name: 'Real Investor', email: 'real.investor@example.com', is_demo: false },
    });
    expect(byRef['BANK-DEMO-1'].user).toMatchObject({ email: 'demo@kolski.app', is_demo: true });
  });

  it('filters by status', async () => {
    const { deposit_id: approvedId } = await depositService.createManualDepositRequest(realUser._id, {
      amount: 10, transfer_reference: 'BANK-DONE', idempotency_key: key(),
    });
    await depositService.createManualDepositRequest(realUser._id, {
      amount: 20, transfer_reference: 'BANK-WAIT', idempotency_key: key(),
    });
    await depositService.approveManualDeposit({ depositId: approvedId, adminUserId: realUser._id });

    const pending = await asAdmin('/api/v1/admin/deposits?status=pending').expect(200);
    const completed = await asAdmin('/api/v1/admin/deposits?status=completed').expect(200);

    expect(pending.body.data.items.map((item) => item.transfer_reference)).toEqual(['BANK-WAIT']);
    expect(completed.body.data.items.map((item) => item.transfer_reference)).toEqual(['BANK-DONE']);
  });

  it('is refused to a normal user', async () => {
    await request(app)
      .get('/api/v1/admin/deposits')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(403);
  });
});

describe('GET /api/v1/admin/withdrawals', () => {
  it('returns each request with its requester, marking the demo account', async () => {
    await withdrawalService.createManualWithdrawalRequest(realUser._id, {
      amount: 100, destination_reference: 'DEST-REAL', idempotency_key: key(),
    });
    await withdrawalService.createManualWithdrawalRequest(demoUser._id, {
      amount: 40, destination_reference: 'DEST-DEMO', idempotency_key: key(),
    });

    const res = await asAdmin('/api/v1/admin/withdrawals?status=pending').expect(200);

    expect(res.body.data.total).toBe(2);
    const byRef = Object.fromEntries(res.body.data.items.map((item) => [item.destination_reference, item]));
    expect(byRef['DEST-REAL']).toMatchObject({
      amount: 100,
      status: 'pending',
      user: { name: 'Real Investor', email: 'real.investor@example.com', is_demo: false },
    });
    expect(byRef['DEST-DEMO'].user).toMatchObject({ email: 'demo@kolski.app', is_demo: true });
  });

  it('is refused to a normal user', async () => {
    await request(app)
      .get('/api/v1/admin/withdrawals')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(403);
  });
});
