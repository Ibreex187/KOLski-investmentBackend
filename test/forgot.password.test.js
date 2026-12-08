// Forgot-password OTP flow and auth email delivery, against a real (in-memory) MongoDB.
// The mailer is mocked; each test controls how (and how slowly) a send completes.

process.env.FORGOT_PASSWORD_RATE_LIMIT_MAX = '100';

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

const mailer = require('../utils/mailer');
const UserModel = require('../models/user.model');
const SessionModel = require('../models/session.model');
const EmailRegistryModel = require('../models/email.registry.model');
const OtpModel = require('../models/otp.model');

jest.setTimeout(120000);

const GENERIC_REQUEST_MESSAGE = /^If the email exists, an OTP has been sent/;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let app;
let request;

const otpFromLastEmail = () => {
  const calls = mailer.sendOtpEmail.mock.calls;
  return calls[calls.length - 1][2];
};

const createUser = (email = 'reset.user@example.com') => UserModel.create({
  name: 'Reset User',
  username: `user${Math.random().toString(36).slice(2, 10)}`,
  email,
  password: 'password123',
  isVerified: true,
});

beforeAll(async () => {
  await startMemoryMongo();
  await Promise.all([UserModel.init(), EmailRegistryModel.init(), OtpModel.init()]);
  request = require('supertest');
  app = require('../app');
});

afterAll(async () => {
  await stopMemoryMongo();
});

beforeEach(async () => {
  jest.clearAllMocks();
  mailer.sendOtpEmail.mockResolvedValue(null);
  mailer.sendVerificationEmail.mockResolvedValue(null);
  await resetCollections();
  await Promise.all([
    UserModel.deleteMany({}),
    SessionModel.deleteMany({}),
    EmailRegistryModel.deleteMany({}),
    OtpModel.deleteMany({}),
  ]);
});

describe('email delivery is finished before responding', () => {
  it('sends the forgot-password OTP email before answering', async () => {
    await createUser();
    let sent = false;
    mailer.sendOtpEmail.mockImplementationOnce(async () => {
      await delay(100);
      sent = true;
    });

    const res = await request(app).post('/api/v1/forgot-password').send({ email: 'reset.user@example.com' });

    expect(res.statusCode).toBe(200);
    expect(sent).toBe(true);
  });

  it('keeps the forgot-password answer generic when the email fails, logs it, and drops the unsent code', async () => {
    await createUser();
    mailer.sendOtpEmail.mockRejectedValueOnce(new Error('SMTP is not configured'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await request(app).post('/api/v1/forgot-password').send({ email: 'reset.user@example.com' });

      expect(res.statusCode).toBe(200);
      expect(res.body.message).toMatch(GENERIC_REQUEST_MESSAGE);
      expect(consoleError).toHaveBeenCalledWith('Email send failed:', 'SMTP is not configured');
      expect(await OtpModel.countDocuments({})).toBe(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('answers the same way for an unknown email (no account enumeration)', async () => {
    const res = await request(app).post('/api/v1/forgot-password').send({ email: 'nobody@example.com' });

    expect(res.statusCode).toBe(200);
    expect(res.body.message).toMatch(GENERIC_REQUEST_MESSAGE);
    expect(mailer.sendOtpEmail).not.toHaveBeenCalled();
  });

  it('sends the verification email before answering a registration', async () => {
    let sent = false;
    mailer.sendVerificationEmail.mockImplementationOnce(async () => {
      await delay(100);
      sent = true;
    });

    const res = await request(app).post('/api/v1/register').send({
      name: 'New User',
      username: 'newuser1',
      email: 'new.user@example.com',
      password: 'password123',
    });

    expect(res.statusCode).toBe(201);
    expect(sent).toBe(true);
  });
});

describe('forgot-password OTP verification', () => {
  it('works for a Gmail address with dots, typed the same way at every step', async () => {
    await request(app).post('/api/v1/register').send({
      name: 'First Last',
      username: 'firstlast',
      email: 'first.last@gmail.com',
      password: 'password123',
    }).expect(201);

    await request(app).post('/api/v1/forgot-password').send({ email: 'first.last@gmail.com' }).expect(200);
    expect(mailer.sendOtpEmail).toHaveBeenCalledTimes(1);

    const res = await request(app)
      .post('/api/v1/verify-forgot-password-otp')
      .send({ email: 'first.last@gmail.com', otp: otpFromLastEmail() });

    expect(res.statusCode).toBe(200);
    expect(res.body.data.resetToken).toEqual(expect.any(String));
  });

  it('accepts the latest of two codes, and rejects the one it replaced', async () => {
    await createUser();

    await request(app).post('/api/v1/forgot-password').send({ email: 'reset.user@example.com' }).expect(200);
    const firstCode = otpFromLastEmail();

    // Step past the minimum resend interval without waiting for it.
    await OtpModel.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 2 * 60 * 1000) } });

    await request(app).post('/api/v1/forgot-password').send({ email: 'reset.user@example.com' }).expect(200);
    const latestCode = otpFromLastEmail();
    expect(mailer.sendOtpEmail).toHaveBeenCalledTimes(2);

    if (firstCode !== latestCode) {
      const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const old = await request(app)
          .post('/api/v1/verify-forgot-password-otp')
          .send({ email: 'reset.user@example.com', otp: firstCode });
        expect(old.statusCode).toBe(400);
      } finally {
        consoleWarn.mockRestore();
      }
    }

    const res = await request(app)
      .post('/api/v1/verify-forgot-password-otp')
      .send({ email: 'reset.user@example.com', otp: latestCode });

    expect(res.statusCode).toBe(200);
  });

  it('logs why verification failed, without the code, and answers generically', async () => {
    await createUser();
    await request(app).post('/api/v1/forgot-password').send({ email: 'reset.user@example.com' }).expect(200);
    const realCode = otpFromLastEmail();
    const wrongCode = realCode === '000000' ? '111111' : '000000';
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const wrong = await request(app)
        .post('/api/v1/verify-forgot-password-otp')
        .send({ email: 'reset.user@example.com', otp: wrongCode });
      const unknown = await request(app)
        .post('/api/v1/verify-forgot-password-otp')
        .send({ email: 'nobody@example.com', otp: wrongCode });

      expect(wrong.statusCode).toBe(400);
      expect(wrong.body.message).toBe('Invalid OTP or email');
      expect(unknown.body.message).toBe('Invalid OTP or email');

      expect(consoleWarn).toHaveBeenCalledWith(
        'Forgot-password OTP verification failed:',
        expect.objectContaining({ reason: 'wrong_code', attempts: 1, maxAttempts: 5 })
      );
      expect(consoleWarn).toHaveBeenCalledWith(
        'Forgot-password OTP verification failed:',
        expect.objectContaining({ reason: 'not_found', account: 'not_found' })
      );

      const logged = JSON.stringify(consoleWarn.mock.calls);
      expect(logged).not.toContain(wrongCode);
      expect(logged).not.toContain(realCode);
      expect(logged).not.toContain('reset.user@example.com');
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it('reports an expired code as expired', async () => {
    await createUser();
    await request(app).post('/api/v1/forgot-password').send({ email: 'reset.user@example.com' }).expect(200);
    await OtpModel.collection.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await request(app)
        .post('/api/v1/verify-forgot-password-otp')
        .send({ email: 'reset.user@example.com', otp: otpFromLastEmail() });

      expect(res.statusCode).toBe(400);
      expect(consoleWarn).toHaveBeenCalledWith(
        'Forgot-password OTP verification failed:',
        expect.objectContaining({ reason: 'expired' })
      );
    } finally {
      consoleWarn.mockRestore();
    }
  });
});
