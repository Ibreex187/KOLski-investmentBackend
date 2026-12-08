const { waitUntil } = require('@vercel/functions');

// Runs work after the response has been sent, without blocking it.
//
// On Vercel a function can be frozen as soon as it responds, so a plain un-awaited promise
// may never finish (an email that silently never goes out). waitUntil keeps the function
// alive until the promise settles. Outside Vercel (local server, tests) waitUntil has no
// request context and does nothing; the promise simply runs in the long-lived process.
//
// Errors are passed to onError and never reach the caller. Returns the guarded promise so
// tests can wait for it.
function runAfterResponse(promise, onError) {
  const guarded = Promise.resolve(promise).catch((err) => {
    try {
      onError(err);
    } catch {
      // Logging must never turn into an unhandled rejection.
    }
  });
  waitUntil(guarded);
  return guarded;
}

module.exports = { runAfterResponse };
