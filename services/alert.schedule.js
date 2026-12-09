const mongoose = require('mongoose');
const JobStateModel = require('../models/job.state.model');
const PriceAlertModel = require('../models/price.alert.model');
const { getUsMarketSession } = require('../utils/market.hours');
const marketQuota = require('../utils/market.quota');
const marketService = require('./market.service');
const { processActiveAlerts, retryUndelivered, maxSymbolsPerRun } = require('./alert.service');

// One scheduled alert check, as called by the cron endpoint.
//
// Two modes, by quote provider (market.service getQuoteProvider()):
//  * finnhub, mode "every_run": FINNHUB_API_KEY is set. Finnhub allows 60 calls a
//    minute, so every run checks every distinct active symbol (up to
//    ALERT_MAX_SYMBOLS_PER_RUN, default 50) with no daily budget and no pacing. Quotes do
//    not fall back to Alpha Vantage here, so a Finnhub outage cannot spend its daily quota.
//  * alphavantage, mode "paced": no Finnhub key. The gates below ration Alpha Vantage's
//    ~25 calls a day.
//
// Several schedulers call it (cron-job.org every 15 minutes as the primary, GitHub
// Actions every 30 minutes and a daily Vercel Cron as backups). A run stops at the first
// gate that applies, and only the last step requests quotes:
//  1. recent_run       another run started within ALERT_MIN_RUN_GAP_MINUTES (atomic claim)
//  2. (always)         retry undelivered notifications; database only
//  3. weekend / before_open / after_close   outside US market hours
//  4. no_active_alerts nothing to check
//  5. daily_quote_budget_used   the alert check used its ALERT_DAILY_QUOTE_BUDGET today
//  6. trading_reserve  fetching would eat into the calls reserved for trading
//                      (see utils/market.quota.js)
//  7. pacing           the remaining quotes are spread evenly over the rest of the
//                      session, so most 15-minute calls wait for their turn
//  8. fetch            up to ALERT_MAX_SYMBOLS_PER_RUN symbols, least recently checked first
//
// With the free plan's defaults (25 calls a day, 15 reserved for trading, alert budget 10,
// 2 symbols a run) about 5 runs a day fetch quotes: fewer runs, but spread from the open
// to the close. On a paid plan, raise the limits so every symbol is checked every run.

const JOB_ID = 'check-alerts';

const nonNegativeInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const minRunGapMs = () => nonNegativeInt(process.env.ALERT_MIN_RUN_GAP_MINUTES, 10) * 60 * 1000;
const alertQuoteBudget = () => nonNegativeInt(process.env.ALERT_DAILY_QUOTE_BUDGET, 10);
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

async function readJobState(now) {
  const state = await JobStateModel.findById(JOB_ID).lean();
  return {
    alertQuotesToday: state?.quotaDay === utcDay(now) ? state.quotesUsed : 0,
    lastFetchAt: state?.lastFetchAt || null,
  };
}

async function runScheduledAlertCheck(options = {}) {
  const now = options.now || new Date();
  const session = getUsMarketSession(now);
  const budget = alertQuoteBudget();
  const providerLimit = marketQuota.dailyLimit();
  const reserve = marketQuota.tradingReserve();

  const quoteProvider = marketService.getQuoteProvider();
  const finnhubMode = quoteProvider === 'finnhub';
  // Only the counters that apply to the mode: Finnhub's per-minute limit in every_run mode,
  // the Alpha Vantage budget and reserve in paced mode. Alpha Vantage's daily count is in
  // both, since user search and history still use it.
  const quotes = finnhubMode
    ? { finnhubUsedThisMinute: 0, finnhubPerMinuteLimit: marketQuota.finnhubPerMinuteLimit(), alphaVantageUsedToday: 0 }
    : { alertUsedToday: 0, alertBudget: budget, alphaVantageUsedToday: 0, providerDailyLimit: providerLimit, tradingReserve: reserve };
  const result = {
    ran: false,
    skippedReason: null,
    quoteProvider,
    mode: finnhubMode ? 'every_run' : 'paced',
    market: session,
    symbolsChecked: [],
    skippedSymbols: [],
    failedSymbols: [],
    checkedCount: 0,
    triggeredCount: 0,
    notifiedCount: 0,
    retriedCount: 0,
    quotes,
    nextFetchAfter: null,
  };
  const skip = (reason) => ({ ...result, skippedReason: reason });

  if (mongoose.connection.readyState !== 1) return skip('database_unavailable');

  if (!(await claimRun(now))) {
    if (finnhubMode) {
      quotes.finnhubUsedThisMinute = await marketQuota.finnhubCallsThisMinute(now);
      quotes.alphaVantageUsedToday = await marketQuota.providerCallsToday(now);
    } else {
      quotes.alertUsedToday = (await readJobState(now)).alertQuotesToday;
    }
    return skip('recent_run');
  }

  const retry = await retryUndelivered(
    options.sendAlertNotification ? { sendAlertNotification: options.sendAlertNotification } : {}
  );
  result.retriedCount = retry.retried;
  result.notifiedCount = retry.delivered;

  const { alertQuotesToday, lastFetchAt } = await readJobState(now);
  const providerUsed = await marketQuota.providerCallsToday(now);
  quotes.alphaVantageUsedToday = providerUsed;
  if (finnhubMode) {
    quotes.finnhubUsedThisMinute = await marketQuota.finnhubCallsThisMinute(now);
  } else {
    quotes.alertUsedToday = alertQuotesToday;
  }

  if (!session.open) return skip(session.reason);

  const activeSymbols = await PriceAlertModel.distinct('symbol', { status: 'active' });
  if (!activeSymbols.length) return skip('no_active_alerts');

  if (finnhubMode) {
    const summary = await processActiveAlerts({
      getQuote: options.getQuote || ((symbol) => marketService.getQuote(symbol, { fallback: false, allowStale: false })),
      sendAlertNotification: options.sendAlertNotification,
      maxSymbols: options.maxSymbols ?? maxSymbolsPerRun(50),
      skipRetries: true,
    });
    await JobStateModel.updateOne({ _id: JOB_ID }, { $set: { lastFetchAt: now } });

    return {
      ...result,
      ran: true,
      symbolsChecked: summary.symbolsChecked,
      skippedSymbols: summary.skippedSymbols,
      failedSymbols: summary.failedSymbols,
      checkedCount: summary.checkedCount,
      triggeredCount: summary.triggeredCount,
      notifiedCount: result.notifiedCount + summary.notifiedCount,
      quotes: {
        ...quotes,
        finnhubUsedThisMinute: await marketQuota.finnhubCallsThisMinute(now),
        alphaVantageUsedToday: await marketQuota.providerCallsToday(now),
      },
    };
  }

  const budgetLeft = budget - alertQuotesToday;
  const reserveLeft = providerLimit - reserve - providerUsed;
  if (budgetLeft <= 0) return skip('daily_quote_budget_used');
  if (reserveLeft <= 0) return skip('trading_reserve');

  // Spread what is left over the rest of the session: with R quotes left and P symbols a
  // run, about R / P more fetching runs fit in the minutes left, so wait that long between
  // fetches. The first run of the day fetches at once.
  const quotesLeft = Math.min(budgetLeft, reserveLeft);
  const perRun = Math.max(1, Math.min(options.maxSymbols ?? maxSymbolsPerRun(), activeSymbols.length));
  const fetchingRunsLeft = Math.ceil(quotesLeft / perRun);
  const spacingMs = (session.minutesLeft / fetchingRunsLeft) * 60 * 1000;
  if (lastFetchAt && now.getTime() - new Date(lastFetchAt).getTime() < spacingMs) {
    result.nextFetchAfter = new Date(new Date(lastFetchAt).getTime() + spacingMs).toISOString();
    return skip('pacing');
  }

  const summary = await processActiveAlerts({
    getQuote: options.getQuote,
    sendAlertNotification: options.sendAlertNotification,
    maxSymbols: Math.min(perRun, quotesLeft),
    skipRetries: true,
  });

  // One provider call per symbol attempted (a failed quote still costs a call).
  const used = summary.symbolsChecked.length;
  await JobStateModel.updateOne(
    { _id: JOB_ID },
    { $set: { lastFetchAt: now, quotaDay: utcDay(now), quotesUsed: alertQuotesToday + used } }
  );

  return {
    ...result,
    ran: true,
    symbolsChecked: summary.symbolsChecked,
    skippedSymbols: summary.skippedSymbols,
    failedSymbols: summary.failedSymbols,
    checkedCount: summary.checkedCount,
    triggeredCount: summary.triggeredCount,
    notifiedCount: result.notifiedCount + summary.notifiedCount,
    quotes: {
      ...quotes,
      alertUsedToday: alertQuotesToday + used,
      // Real calls are counted as they happen; in tests the quote function is a stub.
      alphaVantageUsedToday: await marketQuota.providerCallsToday(now),
    },
  };
}

module.exports = { runScheduledAlertCheck, JOB_ID };
