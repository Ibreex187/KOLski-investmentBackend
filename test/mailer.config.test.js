// utils/mailer.js transport selection: real SMTP when configured, a throwaway Ethereal
// inbox only for local development, and a loud failure in production without SMTP.

jest.mock('nodemailer', () => ({
  createTestAccount: jest.fn(),
  createTransport: jest.fn(),
  getTestMessageUrl: jest.fn(() => 'https://ethereal.example/preview'),
}));

const nodemailer = require('nodemailer');
const {
  sendVerificationEmail,
  sendWelcomeEmail,
  sendOtpEmail,
  sendNotificationEmail,
} = require('../utils/mailer');

const ENV_KEYS = ['VERCEL', 'NODE_ENV', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'CLIENT_BASE_URL'];
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const sendMail = jest.fn().mockResolvedValue({ messageId: 'test-message' });

beforeEach(() => {
  jest.clearAllMocks();
  ENV_KEYS.forEach((key) => delete process.env[key]);
  nodemailer.createTransport.mockReturnValue({ sendMail });
  nodemailer.createTestAccount.mockResolvedValue({ user: 'ethereal-user', pass: 'ethereal-pass' });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  console.log.mockRestore();
  console.warn.mockRestore();
});

afterAll(() => {
  ENV_KEYS.forEach((key) => {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  });
});

describe('mailer without SMTP configuration', () => {
  it.each([
    ['on Vercel', { VERCEL: '1' }],
    ['when NODE_ENV is production', { NODE_ENV: 'production' }],
  ])('refuses to fall back to Ethereal %s', async (_label, env) => {
    Object.assign(process.env, env, { CLIENT_BASE_URL: 'https://app.example' });

    await expect(sendVerificationEmail('user@example.com', 'User', 'token-1')).rejects.toThrow(
      'SMTP is not configured'
    );
    await expect(sendWelcomeEmail('user@example.com', 'User')).rejects.toThrow('SMTP is not configured');

    expect(nodemailer.createTestAccount).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('still uses an Ethereal test inbox in local development', async () => {
    process.env.NODE_ENV = 'development';

    await sendVerificationEmail('user@example.com', 'User', 'token-1');

    expect(nodemailer.createTestAccount).toHaveBeenCalledTimes(1);
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'smtp.ethereal.email' })
    );
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
});

describe('mailer with SMTP configuration', () => {
  it('sends through the configured SMTP server in production', async () => {
    Object.assign(process.env, {
      VERCEL: '1',
      SMTP_HOST: 'smtp.example.com',
      SMTP_USER: 'mailer',
      SMTP_PASS: 'secret',
      CLIENT_BASE_URL: 'https://app.example/',
    });

    await sendVerificationEmail('user@example.com', 'User', 'token-1');

    expect(nodemailer.createTestAccount).not.toHaveBeenCalled();
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'smtp.example.com' })
    );
    expect(sendMail.mock.calls[0][0].html).toContain('https://app.example/verify-email?token=token-1');
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('CLIENT_BASE_URL', () => {
  const smtp = { SMTP_HOST: 'smtp.example.com', SMTP_USER: 'mailer', SMTP_PASS: 'secret' };

  it('warns in production when it is missing, because links would point at localhost', async () => {
    Object.assign(process.env, smtp, { NODE_ENV: 'production' });

    await sendVerificationEmail('user@example.com', 'User', 'token-1');

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('CLIENT_BASE_URL is not set'));
    expect(sendMail.mock.calls[0][0].html).toContain('http://localhost:3000/verify-email');
  });

  it('does not warn in local development', async () => {
    Object.assign(process.env, smtp, { NODE_ENV: 'development' });

    await sendVerificationEmail('user@example.com', 'User', 'token-1');

    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('product name in emails', () => {
  const smtp = { SMTP_HOST: 'smtp.example.com', SMTP_USER: 'mailer', SMTP_PASS: 'secret', NODE_ENV: 'development' };

  beforeEach(() => {
    Object.assign(process.env, smtp);
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    console.error.mockRestore();
  });

  it.each([
    ['welcome', () => sendWelcomeEmail('user@example.com', 'User'), 'Welcome to KOLski — Account Created'],
    ['verification', () => sendVerificationEmail('user@example.com', 'User', 'token-1'), 'Verify your KOLski email'],
    ['one-time code', () => sendOtpEmail('user@example.com', 'User', '123456'), 'Your KOLski OTP Code'],
    ['notification', () => sendNotificationEmail({ to: 'user@example.com', name: 'User', message: 'Hi' }), 'KOLski Notification'],
  ])('uses KOLski in the %s email', async (_label, send, subject) => {
    await send();

    const mail = sendMail.mock.calls[0][0];
    expect(mail.subject).toBe(subject);
    expect(`${mail.subject} ${mail.html}`).not.toMatch(/Kols Investment/i);
  });

  it('signs the welcome and notification emails as the KOLski team', async () => {
    await sendWelcomeEmail('user@example.com', 'User');
    await sendNotificationEmail({ to: 'user@example.com', name: 'User', message: 'Hi' });

    expect(sendMail.mock.calls[0][0].html).toContain('Welcome to KOLski!');
    expect(sendMail.mock.calls[0][0].html).toContain('The KOLski Team');
    expect(sendMail.mock.calls[1][0].html).toContain('KOLski Team');
  });
});
