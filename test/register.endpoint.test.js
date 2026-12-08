// POST /api/v1/register error responses, against a real (in-memory) MongoDB so the
// unique indexes behind the duplicate checks are genuine.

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
const EmailRegistryModel = require('../models/email.registry.model');

jest.setTimeout(120000);

const PATH = '/api/v1/register';
let app;
let request;

const validUser = (overrides = {}) => ({
  name: 'Test User',
  username: 'testuser1',
  email: 'test.user@example.com',
  password: 'password123',
  ...overrides,
});

beforeAll(async () => {
  await startMemoryMongo();
  await Promise.all([UserModel.init(), EmailRegistryModel.init()]);
  request = require('supertest');
  app = require('../app');
});

afterAll(async () => {
  await stopMemoryMongo();
});

beforeEach(async () => {
  await resetCollections();
  await Promise.all([
    UserModel.deleteMany({}),
    SessionModel.deleteMany({}),
    EmailRegistryModel.deleteMany({}),
  ]);
});

describe('POST /api/v1/register', () => {
  it('registers a valid user', async () => {
    const res = await request(app).post(PATH).send(validUser());

    expect(res.statusCode).toBe(201);
    expect(res.body.success).toBe(true);
  });

  it('still registers (201) when email sending fails, and logs the failure', async () => {
    const mailer = require('../utils/mailer');
    mailer.sendWelcomeEmail.mockRejectedValueOnce(new Error('SMTP is not configured'));
    mailer.sendVerificationEmail.mockRejectedValueOnce(new Error('SMTP is not configured'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await request(app).post(PATH).send(validUser());
      await new Promise((resolve) => setImmediate(resolve));

      expect(res.statusCode).toBe(201);
      expect(consoleError).toHaveBeenCalledWith('Email send failed:', 'SMTP is not configured');
      expect(consoleError.mock.calls.filter(([label]) => label === 'Email send failed:')).toHaveLength(2);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('logs why a resend of the verification email failed, without credentials, and answers generically', async () => {
    const mailer = require('../utils/mailer');
    await request(app).post(PATH).send(validUser()).expect(201);
    await new Promise((resolve) => setImmediate(resolve));

    // Shaped like a nodemailer SMTP auth failure. `command` carries base64 credentials.
    const smtpError = Object.assign(new Error('Invalid login: 535 5.7.8 Username and Password not accepted'), {
      code: 'EAUTH',
      responseCode: 535,
      command: 'AUTH PLAIN AGJvYgBodW50ZXIy',
      response: '535 5.7.8 Username and Password not accepted',
    });
    mailer.sendVerificationEmail.mockRejectedValueOnce(smtpError);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await request(app)
        .post('/api/v1/send-verification')
        .send({ email: validUser().email });

      expect(res.statusCode).toBe(500);
      expect(res.body).toEqual({ success: false, message: 'Error sending verification email' });

      expect(consoleError).toHaveBeenCalledWith(
        'Email send failed:',
        'Invalid login: 535 5.7.8 Username and Password not accepted',
        {
          code: 'EAUTH',
          responseCode: 535,
          command: 'AUTH',
          response: '535 5.7.8 Username and Password not accepted',
        }
      );
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain('AGJvYgBodW50ZXIy');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('names the field in every validation error', async () => {
    const res = await request(app).post(PATH).send({});

    expect(res.statusCode).toBe(400);
    expect(res.body.errors.length).toBeGreaterThan(0);
    res.body.errors.forEach((error) => expect(error.field).toEqual(expect.any(String)));
  });

  it('rejects a non-alphanumeric username with a 400 on the username field', async () => {
    const res = await request(app).post(PATH).send(validUser({ username: 'john_doe' }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ success: false, message: 'Validation failed' });
    expect(res.body.errors).toContainEqual({ field: 'username', message: 'Username must be alphanumeric' });
    expect(res.body.errors.every((error) => error.field === 'username')).toBe(true);
  });

  it.each(['A', '  B  '])('rejects a name shorter than 2 characters after trimming (%j)', async (name) => {
    const res = await request(app).post(PATH).send(validUser({ name }));

    expect(res.statusCode).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'name', message: 'Name must be at least 2 characters' }]);
  });

  it('accepts a 2-character name and stores it trimmed', async () => {
    await request(app).post(PATH).send(validUser({ name: '  Al  ' })).expect(201);

    const saved = await UserModel.findOne({ email: validUser().email });
    expect(saved.name).toBe('Al');
  });

  it('returns 409 for a duplicate username', async () => {
    await request(app).post(PATH).send(validUser()).expect(201);

    const res = await request(app)
      .post(PATH)
      .send(validUser({ email: 'someone.else@example.com' }));

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({
      success: false,
      message: 'Username already taken',
      errors: [{ field: 'username', message: 'Username already taken' }],
    });
  });

  it('returns 409 for a duplicate email', async () => {
    await request(app).post(PATH).send(validUser()).expect(201);

    const res = await request(app)
      .post(PATH)
      .send(validUser({ username: 'otheruser2' }));

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({
      success: false,
      message: 'Email already registered',
      errors: [{ field: 'email', message: 'Email already registered' }],
    });
  });
});
