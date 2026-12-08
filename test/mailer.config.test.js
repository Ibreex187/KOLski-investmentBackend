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

describe('branded email layout', () => {
  const smtp = {
    SMTP_HOST: 'smtp.example.com',
    SMTP_USER: 'mailer',
    SMTP_PASS: 'secret',
    NODE_ENV: 'development',
    CLIENT_BASE_URL: 'https://kolski.example/',
  };
  const HOSTILE_NAME = '<script>alert("x")</script>';

  // [label, send(name), expected subject, expected heading]
  const emails = [
    ['welcome', (name) => sendWelcomeEmail('user@example.com', name), 'Welcome to KOLski — Account Created', 'Welcome to KOLski'],
    ['verification', (name) => sendVerificationEmail('user@example.com', name, 'token-1'), 'Verify your KOLski email', 'Verify your email address'],
    ['one-time code', (name) => sendOtpEmail('user@example.com', name, '123456', 'forgot_password'), 'Your KOLski OTP Code', 'Your one-time code'],
    ['notification', (name) => sendNotificationEmail({ to: 'user@example.com', name, message: 'Hi' }), 'KOLski Notification', 'KOLski Notification'],
  ];

  beforeEach(() => {
    Object.assign(process.env, smtp);
  });

  const lastMail = () => sendMail.mock.calls[sendMail.mock.calls.length - 1][0];

  it.each(emails)('sends the %s email in the shared layout, as HTML and plain text', async (_label, send, subject, heading) => {
    await send('User');

    const mail = lastMail();
    expect(mail.subject).toBe(subject);

    // HTML: header, heading, sign-off and footer link to the client app.
    expect(mail.html).toMatch(/^<!doctype html>/);
    expect(mail.html).toContain('Paper trading with real market data');
    expect(mail.html).toContain(`<h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;color:#e2e8f0;">${heading}</h1>`);
    expect(mail.html).toContain('Hi User,');
    expect(mail.html).toContain('The KOLski Team');
    expect(mail.html).toContain('<a href="https://kolski.example"');

    // Plain text: same content, no markup.
    expect(mail.text).toContain('KOLski — Paper trading with real market data');
    expect(mail.text).toContain(heading);
    expect(mail.text).toContain('Hi User,');
    expect(mail.text).toContain('The KOLski Team');
    expect(mail.text).toContain('https://kolski.example');
    expect(mail.text).not.toMatch(/<[a-z!/]/i);
  });

  it.each(emails)('escapes markup in the name in the %s email', async (_label, send) => {
    await send(HOSTILE_NAME);

    const { html } = lastMail();
    expect(html).not.toContain('<script>');
    expect(html).toContain('Hi &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;,');
  });

  it.each(emails)('never says "Kols Investment" in the %s email', async (_label, send) => {
    await send('User');

    const mail = lastMail();
    expect(`${mail.subject}\n${mail.html}\n${mail.text}`).not.toMatch(/Kols Investment/i);
  });

  it('escapes the title and message of a notification', async () => {
    await sendNotificationEmail({
      to: 'user@example.com',
      name: 'User',
      title: 'Alert <b>AAPL</b>',
      message: 'Price is <img src=x onerror=alert(1)> now',
    });

    const mail = lastMail();
    expect(mail.subject).toBe('Alert <b>AAPL</b>'); // subjects are plain text, not HTML
    expect(mail.html).not.toMatch(/<b>AAPL|<img/);
    expect(mail.html).toContain('Alert &lt;b&gt;AAPL&lt;/b&gt;');
    expect(mail.html).toContain('Price is &lt;img src=x onerror=alert(1)&gt; now');
  });

  it('puts the code, the verification link and the welcome text where they belong', async () => {
    await sendOtpEmail('user@example.com', 'User', '123456', 'forgot_password');
    expect(lastMail().html).toContain('Use this code for resetting your password:');
    expect(lastMail().html).toContain('>123456</p>');
    expect(lastMail().text).toContain('123456');

    await sendVerificationEmail('user@example.com', 'User', 'tok en/1');
    expect(lastMail().html).toContain('href="https://kolski.example/verify-email?token=tok%20en%2F1"');
    expect(lastMail().text).toContain('Verify email: https://kolski.example/verify-email?token=tok%20en%2F1');

    await sendWelcomeEmail('user@example.com', 'User');
    expect(lastMail().html).toContain('Welcome to KOLski! Your account has been successfully created.');
  });
});

describe('escapeHtml', () => {
  const { escapeHtml } = require('../utils/email.layout');

  it('escapes the five HTML special characters and tolerates empty values', () => {
    expect(escapeHtml(`<a href="x">Tom & Jerry's</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });
});
