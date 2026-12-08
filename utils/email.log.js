// One log line for a failed email send, with enough detail to diagnose it from the runtime
// logs (Vercel) without exposing anything secret.
//
// Only named, non-secret fields are copied off the error. The error object itself is never
// logged, because nodemailer errors can carry the transport config, which includes the
// SMTP password.
const MAX_RESPONSE_LENGTH = 500;

function describeEmailError(err) {
  const details = {};
  if (err?.code !== undefined) details.code = err.code;

  // Set by nodemailer when the SMTP server rejected a command: the command, the reply code,
  // and the server's reply text (e.g. "535 5.7.8 Username and Password not accepted").
  if (err?.responseCode !== undefined) details.responseCode = err.responseCode;
  if (typeof err?.command === 'string') details.command = err.command.split(' ')[0];
  if (typeof err?.response === 'string') details.response = err.response.slice(0, MAX_RESPONSE_LENGTH);

  return details;
}

function logEmailFailure(err) {
  const message = err?.message || String(err);
  const details = describeEmailError(err);

  if (Object.keys(details).length) {
    console.error('Email send failed:', message, details);
  } else {
    console.error('Email send failed:', message);
  }
}

module.exports = { logEmailFailure, describeEmailError };
