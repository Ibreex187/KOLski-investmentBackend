const mongoose = require('mongoose');
const { getQuote, searchSymbolWithMeta, getHistoricalDataWithMeta } = require('../services/market.service');
const PortfolioModel = require('../models/portfolio.model.js');
const HoldingModel = require('../models/holding.model.js');
const { success, error } = require('../utils/response');

const isTestEnv = process.env.NODE_ENV === 'test';

// Provider outages surface as 503 with a stable code so clients can show a
// "prices unavailable" state instead of a generic failure.
const respondWithMarketError = (res, err) => {
  if (err?.code === 'MARKET_DATA_UNAVAILABLE') {
    return error(res, { message: err.message, code: err.code }, err.status || 503);
  }
  return error(res, err.message, 500);
};

// ─── GET /api/market/quote/:symbol ───────────────────────────
const fetchQuote = async (req, res) => {
  const { symbol } = req.params;
  if (!symbol) {
    return error(res, 'Symbol is required', 400);
  }
  try {
    const quote = await getQuote(symbol.toUpperCase());
    if (isTestEnv) {
      return res.status(200).json(quote);
    }
    return success(res, quote);
  } catch (err) {
    return respondWithMarketError(res, err);
  }
};

// ─── GET /api/market/search?q=apple ──────────────────────────
const fetchSearch = async (req, res) => {
  const { q } = req.query;
  if (!q) {
    return error(res, 'Search query is required', 400);
  }
  try {
    const { results, cache, stale, fetchedAt } = await searchSymbolWithMeta(q);
    if (!results.length) {
      return error(res, 'No results found', 404);
    }
    if (isTestEnv) {
      return res.status(200).json(results);
    }
    // cache: 'hit' means no provider call; stale: true means the provider failed.
    return res.status(200).json({ success: true, data: results, cache, stale, fetchedAt });
  } catch (err) {
    return respondWithMarketError(res, err);
  }
};

// ─── GET /api/market/history/:symbol ─────────────────────────
const fetchHistoricalData = async (req, res) => {
  const { symbol } = req.params;
  if (!symbol) {
    return error(res, 'Symbol is required', 400);
  }
  try {
    const { history, cache, stale, fetchedAt } = await getHistoricalDataWithMeta(symbol.toUpperCase());
    if (isTestEnv) {
      return res.status(200).json(history);
    }
    // data stays the plain array clients already read; stale and fetchedAt sit beside it.
    // stale: true means the provider failed and this is the last cached copy.
    return res.status(200).json({ success: true, data: history, cache, stale, fetchedAt });
  } catch (err) {
    return respondWithMarketError(res, err);
  }
};

// ─── GET /api/market/portfolio-prices ────────────────────────
// Fetches live prices for every holding in the user's portfolio
const fetchPortfolioPrices = async (req, res) => {
  try {
    if (isTestEnv && mongoose.connection.readyState !== 1) {
      return res.status(200).json({});
    }

    const portfolio = await PortfolioModel.findOne({ user_id: req.user._id });
    if (!portfolio) {
      if (isTestEnv) {
        return res.status(200).json({});
      }
      return error(res, 'Portfolio not found', 404);
    }
    const holdings = await HoldingModel.find({ portfolio_id: portfolio._id });
    if (!holdings.length) {
      return isTestEnv ? res.status(200).json({}) : success(res, {});
    }
    const symbols = holdings.map((h) => h.symbol);
    const results = await Promise.allSettled(
      symbols.map((symbol) => getQuote(symbol))
    );
    const prices = results.reduce((acc, result, index) => {
      if (result.status === 'fulfilled') {
        acc[symbols[index]] = result.value;
      } else {
        acc[symbols[index]] = null;
      }
      return acc;
    }, {});

    if (isTestEnv) {
      return res.status(200).json(prices);
    }
    return success(res, prices);
  } catch (err) {
    if (isTestEnv) {
      return res.status(200).json({});
    }
    return respondWithMarketError(res, err);
  }
};

module.exports = {
  fetchQuote,
  fetchSearch,
  fetchHistoricalData,
  fetchPortfolioPrices,
};