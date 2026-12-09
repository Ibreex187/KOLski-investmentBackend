const mongoose = require('mongoose');
const MarketCacheModel = require('../models/market.cache.model');

// Market-data cache in MongoDB (market_cache collection), shared by every serverless
// instance. Each entry is "fresh" for a while after fetchedAt and kept until purgeAt, so an
// older copy can still be served, marked stale, when a provider fails. Without a database
// connection both functions do nothing, and a cache error never fails the request.

// Seconds from an environment variable, or the fallback when unset or invalid.
function cacheSeconds(envName, fallback) {
  const parsed = Number.parseInt(process.env[envName], 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const isConnected = () => mongoose.connection.readyState === 1;

// Returns null, or { value, fetchedAt, ageSeconds, fresh }.
async function readCache(key, freshSeconds, now = new Date()) {
  if (!isConnected()) return null;
  try {
    const doc = await MarketCacheModel.findById(key).lean();
    if (!doc) return null;
    const ageSeconds = (now - new Date(doc.fetchedAt)) / 1000;
    return { value: doc.value, fetchedAt: doc.fetchedAt, ageSeconds, fresh: ageSeconds < freshSeconds };
  } catch (error) {
    console.warn('Market cache read failed:', error.message);
    return null;
  }
}

async function writeCache(key, value, keepSeconds, now = new Date()) {
  if (!isConnected()) return;
  try {
    await MarketCacheModel.updateOne(
      { _id: key },
      { $set: { value, fetchedAt: now, purgeAt: new Date(now.getTime() + keepSeconds * 1000) } },
      { upsert: true }
    );
  } catch (error) {
    console.warn('Market cache write failed:', error.message);
  }
}

module.exports = { cacheSeconds, readCache, writeCache };
