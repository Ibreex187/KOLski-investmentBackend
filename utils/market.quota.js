const mongoose = require('mongoose');
const JobStateModel = require('../models/job.state.model');

// Counts real calls to the market-data provider (cache hits are not calls) per UTC day,
// across every serverless instance, so the scheduled alert check can leave the part of
// the daily quota that trading needs alone.
//
// Daily limit and split (defaults match the provider's free plan, ~25 calls a day):
//   MARKET_DATA_DAILY_LIMIT      25  calls a day the provider allows
//   MARKET_DATA_TRADING_RESERVE  15  calls the alert check may never use: quotes, trades,
//                                    search and history for users
// The alert check may therefore only call while today's total is below 25 - 15 = 10.
// Counting never blocks or breaks a user request: if the database is unavailable the call
// simply is not counted.

const DOC_ID = 'market-data';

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

async function providerCallsToday(now = new Date()) {
  if (mongoose.connection.readyState !== 1) return 0;
  const state = await JobStateModel.findById(DOC_ID).lean();
  return state?.quotaDay === utcDay(now) ? state.quotesUsed : 0;
}

module.exports = {
  DOC_ID,
  dailyLimit,
  tradingReserve,
  recordProviderCall,
  providerCallsToday,
};
