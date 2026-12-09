const mongoose = require('mongoose');

// Durable cache for market data (quotes, symbol search, daily history), shared by every
// serverless instance; read and written through utils/market.cache.js. A copy counts as fresh for a configurable time after fetchedAt;
// older copies are kept until purgeAt so they can still be served, marked stale, when the
// provider fails. MongoDB's TTL monitor deletes documents once purgeAt has passed.
const marketCacheSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  value: { type: mongoose.Schema.Types.Mixed, required: true },
  fetchedAt: { type: Date, required: true },
  purgeAt: { type: Date, required: true },
}, { strict: 'throw', versionKey: false, collection: 'market_cache' });

marketCacheSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

const MarketCacheModel = mongoose.models.MarketCache || mongoose.model('MarketCache', marketCacheSchema);

module.exports = MarketCacheModel;
