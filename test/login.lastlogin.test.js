// lastLogin is recorded on login and returned both in the login response and by /me,
// against a real (in-memory) MongoDB.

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

jest.setTimeout(120000);

const PASSWORD = 'password123';
const OLD_LOGIN = new Date('2025-01-01T00:00:00Z');
let app;
let request;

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
    name: 'Login User',
    username: 'loginuser',
    email: 'login.user@example.com',
    password: PASSWORD,
    isVerified: true,
    lastLogin: OLD_LOGIN,
  });
});

describe('lastLogin', () => {
  it('is updated by login and returned by both the login response and /me', async () => {
    const before = Date.now();

    const login = await request(app)
      .post('/api/v1/login')
      .send({ email: 'login.user@example.com', password: PASSWORD });

    expect(login.statusCode).toBe(200);
    const loginLastLogin = new Date(login.body.user.lastLogin).getTime();
    expect(loginLastLogin).toBeGreaterThanOrEqual(before - 1000);

    const me = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${login.body.token}`);

    expect(me.statusCode).toBe(200);
    expect(me.body.data.lastLogin).toEqual(expect.any(String));
    expect(new Date(me.body.data.lastLogin).getTime()).toBe(loginLastLogin);
    expect(new Date(me.body.data.lastLogin).getTime()).toBeGreaterThan(OLD_LOGIN.getTime());
  });
});
