const mongoose = require('mongoose');
const JobStateModel = require('../models/job.state.model');
const { getUsMarketSession } = require('../utils/market.hours');
const { processActiveAlerts, retryUndelivered, maxSymbolsPerRun } = require('./alert.service');

// One scheduled alert check, as called by the cron endpoint.
//
// Several schedulers call it (cron-job.org every 15 minutes as the primary, GitHub
// Actions every 30 minutes and a daily Vercel Cron as backups), so a run:
//  1. claims the job atomically; a run within ALERT_MIN_RUN_GAP_MINUTES of the last one
//     stops here ("recent_run"), so the backups cost nothing when the primary is working;
//  2. retries undelivered notifications (database only, no market data);
//  3. stops outside US market hours ("weekend", "before_open", "after_close") without
//     any market-data call;
//  4. checks as many symbols as the per-run limit and the daily quote budget allow,
//     least recently checked first, and records the quotes it used.
//
// The market-data provider's free plan allows about 25 calls a day, shared with every
// user quote and trade. ALERT_DAILY_QUOTE_BUDGET (default 12) is the alert check's share,
// so trading keeps working. On a paid plan, raise it and ALERT_MAX_SYMBOLS_PER_RUN so
// every symbol is checked on every run.

const JOB_ID = 'check-alerts';

const positiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const minRunGapMs = () => positiveInt(process.env.ALERT_MIN_RUN_GAP_MINUTES, 10) * 60 * 1000;
const dailyQuoteBudget = () => positiveInt(process.env.ALERT_DAILY_QUOTE_BUDGET, 12);
const utcDay = (date) => date.toISOString().slice(0, 10);

// True if this run may go ahead: no other run started within the minimum gap. Atomic, so
// of two runs that arrive together exactly one wins.
async function claimRun(now) {
  try {
    const claimed = await JobStateModel.findOneAndUpdate(
      {
        _id: JOB_ID,
        $or: [{ lastStartedAt: null }, { lastStartedAt: { $lte: new Date(now.getTime() - minRunGapMs()) } }],
      },
      { $set: { lastStartedAt: now } },
      { upsert: true, returnDocument: 'after' }
    );
    return Boolean(claimed);
  } catch (error) {
    // The filter did not match the existing document, so the upsert tried to insert a
    // second one with the same _id: another run holds the job.
    if (error?.code === 11000) return false;
    throw error;
  }
}

async function readQuotesUsedToday(now) {
  const state = await JobStateModel.findById(JOB_ID).lean();
  return state?.quotaDay === utcDay(now) ? state.quotesUsed : 0;
}

async function runScheduledAlertCheck(options = {}) {
  const now = options.now || new Date();
  const session = getUsMarketSession(now);
  const budget = dailyQuoteBudget();

  const result = {
    ran: false,
    skippedReason: null,
    market: session,
    symbolsChecked: [],
    skippedSymbols: [],
    failedSymbols: [],
    checkedCount: 0,
    triggeredCount: 0,
    notifiedCount: 0,
    retriedCount: 0,
    quotesUsedToday: 0,
    dailyQuoteBudget: budget,
  };

  if (mongoose.connection.readyState !== 1) {
    result.skippedReason = 'database_unavailable';
    return result;
  }

  if (!(await claimRun(now))) {
    result.skippedReason = 'recent_run';
    result.quotesUsedToday = await readQuotesUsedToday(now);
    return result;
  }

  const retry = await retryUndelivered(
    options.sendAlertNotification ? { sendAlertNotification: options.sendAlertNotification } : {}
  );
  result.retriedCount = retry.retried;
  result.notifiedCount = retry.delivered;

  const usedBefore = await readQuotesUsedToday(now);
  result.quotesUsedToday = usedBefore;

  if (!session.open) {
    result.skippedReason = session.reason;
    return result;
  }

  const allowed = Math.min(options.maxSymbols ?? maxSymbolsPerRun(), Math.max(0, budget - usedBefore));
  if (allowed === 0) {
    result.skippedReason = 'daily_quote_budget_used';
    return result;
  }

  const summary = await processActiveAlerts({
    getQuote: options.getQuote,
    sendAlertNotification: options.sendAlertNotification,
    maxSymbols: allowed,
    skipRetries: true,
  });

  // One provider call per symbol attempted (a failed quote still costs a call).
  const used = summary.symbolsChecked.length;
  if (used > 0) {
    await JobStateModel.updateOne(
      { _id: JOB_ID },
      { $set: { quotaDay: utcDay(now), quotesUsed: usedBefore + used } }
    );
  }

  return {
    ...result,
    ran: true,
    symbolsChecked: summary.symbolsChecked,
    skippedSymbols: summary.skippedSymbols,
    failedSymbols: summary.failedSymbols,
    checkedCount: summary.checkedCount,
    triggeredCount: summary.triggeredCount,
    notifiedCount: result.notifiedCount + summary.notifiedCount,
    quotesUsedToday: usedBefore + used,
  };
}

module.exports = { runScheduledAlertCheck, JOB_ID };
