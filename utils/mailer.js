const nodemailer = require('nodemailer');
const { BRAND, getClientBaseUrl, renderEmail } = require('./email.layout');

function isProductionEnvironment() {
  return Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';
}

async function createTransporter() {
  const hasSmtpConfig = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS;

  if (hasSmtpConfig) {
    return {
      hasSmtpConfig,
      transporter: nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT) || 587,
        secure: process.env.SMTP_SECURE === 'true',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      })
    };
  }

  // Ethereal is a throwaway test inbox: fine locally, but in production it would silently
  // "deliver" real users' mail to nowhere. Fail loudly instead.
  if (isProductionEnvironment()) {
    throw new Error('SMTP is not configured: set SMTP_HOST, SMTP_USER and SMTP_PASS');
  }

  const testAccount = await nodemailer.createTestAccount();
  return {
    hasSmtpConfig,
    transporter: nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass,
      },
    })
  };
}

// Links in emails point at the client app. Missing in production means they would point
// at localhost, which is worth a warning.
function clientBaseUrlForLinks() {
  if (!process.env.CLIENT_BASE_URL && isProductionEnvironment()) {
    console.warn('CLIENT_BASE_URL is not set: email links will point at http://localhost:3000');
  }
  return getClientBaseUrl();
}

// Renders the branded layout (HTML and plain text) and sends it.
async function sendBrandedEmail({ to, subject, heading, greetingName, blocks }) {
  if (!to) throw new Error('Missing recipient email');

  const { transporter, hasSmtpConfig } = await createTransporter();
  const fromAddress = process.env.FROM_EMAIL || process.env.SMTP_USER || 'no-reply@example.com';
  const { html, text } = renderEmail({ heading, greetingName, blocks });

  const info = await transporter.sendMail({ from: fromAddress, to, subject, html, text });

  if (!hasSmtpConfig) {
    console.log('Ethereal preview URL:', nodemailer.getTestMessageUrl(info));
  }

  return info;
}

async function sendWelcomeEmail(to, name, username = '') {
  const clientBaseUrl = clientBaseUrlForLinks();

  return sendBrandedEmail({
    to,
    subject: `Welcome to ${BRAND} — Account Created`,
    heading: `Welcome to ${BRAND}`,
    greetingName: name || username,
    blocks: [
      { type: 'paragraph', text: `Welcome to ${BRAND}! Your account has been successfully created.` },
      {
        type: 'paragraph',
        text: 'Once your email is verified, request a deposit of virtual cash. When an admin approves it, you can start trading at live prices.',
      },
      { type: 'button', label: `Open ${BRAND}`, url: `${clientBaseUrl}/login` },
    ],
  });
}

// What the one-time code is for, in words, by the purpose the OTP service passes in.
const OTP_PURPOSE_TEXT = {
  verification: 'verifying your email',
  forgot_password: 'resetting your password',
  forgot_password_reset: 'resetting your password',
};

async function sendOtpEmail(to, name, otp, context = 'verification') {
  const purpose = OTP_PURPOSE_TEXT[context] || 'your request';
  const minutes = process.env.OTP_EXPIRY_MINUTES || 10;

  return sendBrandedEmail({
    to,
    subject: `Your ${BRAND} OTP Code`,
    heading: 'Your one-time code',
    greetingName: name,
    blocks: [
      { type: 'paragraph', text: `Use this code for ${purpose}:` },
      { type: 'code', text: otp },
      { type: 'note', text: `This code expires in ${minutes} minutes.` },
      { type: 'note', text: 'If you did not request this, you can ignore this email.' },
    ],
  });
}

async function sendVerificationEmail(to, name, token) {
  if (!to) throw new Error('Missing recipient email');
  if (!token) throw new Error('Missing verification token');

  const verifyUrl = `${clientBaseUrlForLinks()}/verify-email?token=${encodeURIComponent(token)}`;

  return sendBrandedEmail({
    to,
    subject: `Verify your ${BRAND} email`,
    heading: 'Verify your email address',
    greetingName: name,
    blocks: [
      { type: 'paragraph', text: 'Please verify your email address to finish setting up your account.' },
      { type: 'button', label: 'Verify email', url: verifyUrl },
      { type: 'link', label: 'If the button does not work, open this link:', url: verifyUrl, htmlOnly: true },
      { type: 'note', text: `Or enter this token on the verification page: ${token}` },
    ],
  });
}

async function sendNotificationEmail({ to, name, title, message }) {
  const heading = title || `${BRAND} Notification`;

  return sendBrandedEmail({
    to,
    subject: heading,
    heading,
    greetingName: name,
    blocks: [
      { type: 'paragraph', text: message || 'You have a new notification.' },
      { type: 'button', label: 'View notifications', url: `${clientBaseUrlForLinks()}/notifications` },
    ],
  });
}

module.exports = { sendWelcomeEmail, sendOtpEmail, sendVerificationEmail, sendNotificationEmail };
