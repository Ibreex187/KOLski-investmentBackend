const mongoose = require('mongoose');
const JobStateModel = require('../models/job.state.model');

// Market-data quotas, shared by every serverless instance through the database.
//
// Alpha Vantage (daily): counts real calls (cache hits are not calls) per UTC day, so the
// scheduled alert check can leave the part of the daily quota that trading needs alone.
// Only Alpha Vantage calls are counted here; Finnhub has its own per-minute limiter below.
//
// Daily limit and split (defaults match the provider's free plan, ~25 calls a day):
//   MARKET_DATA_DAILY_LIMIT      25  calls a day the provider allows
//   MARKET_DATA_TRADING_RESERVE  15  calls the alert check may never use: quotes, trades,
//                                    search and history for users
// The alert check may therefore only call while today's total is below 25 - 15 = 10.
// Counting never blocks or breaks a user request: if the database is unavailable the call
// simply is not counted.

const DOC_ID = 'market-data';
const FINNHUB_DOC_ID = 'finnhub';

const nonNegativeInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const dailyLimit = () => nonNegativeInt(process.env.MARKET_DATA_DAILY_LIMIT, 25);
const tradingReserve = () => nonNegativeInt(process.env.MARKET_DATA_TRADING_RESERVE, 15);
const utcDay = (date) => date.toISOString().slice(0, 10);

async function recordProviderCall(now = new Date()) {
  if (mongoose.connection.readyState !== 1) return;
  const day = utcDay(now);

  try {
    const counted = await JobStateModel.updateOne({ _id: DOC_ID, quotaDay: day }, { $inc: { quotesUsed: 1 } });
    if (counted.matchedCount > 0) return;

    // First call of the day (or ever): start the day's count at 1.
    try {
      await JobStateModel.updateOne(
        { _id: DOC_ID, quotaDay: { $ne: day } },
        { $set: { quotaDay: day, quotesUsed: 1 } },
        { upsert: true }
      );
    } catch (error) {
      // Another call started the day first; count this one on top.
      if (error?.code !== 11000) throw error;
      await JobStateModel.updateOne({ _id: DOC_ID, quotaDay: day }, { $inc: { quotesUsed: 1 } });
    }
  } catch (error) {
    console.warn('Could not count a market-data call:', error.message);
  }
}

// Finnhub (per minute): the free plan allows 60 calls a minute; stay under
// FINNHUB_MAX_CALLS_PER_MINUTE (default 50). Returns true if this call may go ahead, and
// counts it. Atomic across instances: of many calls racing for the last slot, one wins.
// Without a database the call is allowed (Finnhub's own 429 then triggers the fallback).
const finnhubPerMinuteLimit = () => nonNegativeInt(process.env.FINNHUB_MAX_CALLS_PER_MINUTE, 50);
const minuteKey = (date) => date.toISOString().slice(0, 16);

async function reserveFinnhubCall(now = new Date()) {
  if (mongoose.connection.readyState !== 1) return true;
  const limit = finnhubPerMinuteLimit();
  if (limit === 0) return false;
  const window = minuteKey(now);

  const take = () => JobStateModel.updateOne(
    { _id: FINNHUB_DOC_ID, windowKey: window, windowCount: { $lt: limit } },
    { $inc: { windowCount: 1 } }
  );

  try {
    if ((await take()).matchedCount > 0) return true;

    // Either this minute is full, or it has not started yet: start it with this call.
    try {
      const started = await JobStateModel.updateOne(
        { _id: FINNHUB_DOC_ID, windowKey: { $ne: window } },
        { $set: { windowKey: window, windowCount: 1 } },
        { upsert: true }
      );
      if (started.modifiedCount > 0 || started.upsertedCount > 0) return true;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
    // Another call started the minute first: try once more for a slot in it.
    return (await take()).matchedCount > 0;
  } catch (error) {
    console.warn('Could not check the Finnhub rate limit:', error.message);
    return true;
  }
}

async function finnhubCallsThisMinute(now = new Date()) {
  if (mongoose.connection.readyState !== 1) return 0;
  const state = await JobStateModel.findById(FINNHUB_DOC_ID).lean();
  return state?.windowKey === minuteKey(now) ? state.windowCount : 0;
}

async function providerCallsToday(now = new Date()) {
  if (mongoose.connection.readyState !== 1) return 0;
  const state = await JobStateModel.findById(DOC_ID).lean();
  return state?.quotaDay === utcDay(now) ? state.quotesUsed : 0;
}

module.exports = {
  DOC_ID,
  FINNHUB_DOC_ID,
  finnhubPerMinuteLimit,
  reserveFinnhubCall,
  finnhubCallsThisMinute,
  dailyLimit,
  tradingReserve,
  recordProviderCall,
  providerCallsToday,
};
