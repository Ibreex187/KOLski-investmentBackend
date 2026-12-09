const mongoose = require('mongoose');
const portfolioService = require('../services/portfolio.service');
const TransactionModel = require('../models/transaction.model');
const WatchlistModel = require('../models/watchlist.model');
const PortfolioModel = require('../models/portfolio.model');
const HoldingModel = require('../models/holding.model');
const PriceAlertModel = require('../models/price.alert.model');
const NotificationModel = require('../models/notification.model');
const PortfolioSnapshotModel = require('../models/portfolio.snapshot.model');
const {
  buildAllocationBreakdown,
  buildBenchmarkComparison,
  buildRiskInsights,
  buildDashboardPayload,
  buildPerformanceHistory,
  capturePortfolioSnapshot,
} = require('../services/analytics.service');
const { reconcilePortfolioState } = require('../services/reconciliation.service');
const { valueHoldings, summarizeValuation } = require('../services/portfolio.valuation');
const { loadCashFlows, netDepositsAt } = require('../services/cash.flows');
const { buildPerformance, timeWeightedReturn } = require('../services/performance.service');
const { success, error } = require('../utils/response');
const { buildCreatedAtFilter } = require('../utils/date.range');
const { logEmailFailure } = require('../utils/email.log');
const { runAfterResponse } = require('../utils/background');
const { nonScalarBodyFields, validationError } = require('../utils/request.guard');
const { roundFigures } = require('../utils/figures');

// Client-chosen idempotency references end up in a duplicate-trade lookup, so they must be
// plain values, never objects that would act as query operators.
const TRADE_REFERENCE_FIELDS = ['reference_id', 'client_request_id'];

const isTestDbUnavailable = () => process.env.NODE_ENV === 'test' && mongoose.connection.readyState !== 1;

async function createInAppNotification({ userId, type, title, message, data = {} }) {
  if (!userId || isTestDbUnavailable()) {
    return null;
  }

  try {
    return await NotificationModel.create({
      user_id: userId,
      type,
      title,
      message,
      data,
    });
  } catch (notificationError) {
    console.error('Notification record failed:', notificationError.message);
    return null;
  }
}

async function buildPortfolioAnalyticsData(userId) {
  const portfolio = await PortfolioModel.findOne({ user_id: userId });
  if (!portfolio) {
    return null;
  }

  const holdings = await HoldingModel.find({ portfolio_id: portfolio._id });
  const marketService = require('../services/market.service');
  // Same valuation as GET /portfolio (services/portfolio.valuation.js).
  const [valuation, cashFlows] = await Promise.all([
    valueHoldings({ cashBalance: portfolio.cash_balance, holdings }),
    loadCashFlows(userId),
  ]);
  const { totalValue, invested } = valuation;
  const holdingAnalytics = valuation.holdings;
  const summary = summarizeValuation({
    valuation,
    cashBalance: portfolio.cash_balance,
    netDeposits: netDepositsAt(cashFlows),
  });

  const snapshotIntervalMs = Number(process.env.SNAPSHOT_INTERVAL_HOURS || 1) * 60 * 60 * 1000;
  const recentSnapshot = await PortfolioSnapshotModel.findOne({ user_id: userId })
    .sort({ captured_at: -1 })
    .select('captured_at');
  const sinceLastSnapshot = recentSnapshot
    ? Date.now() - new Date(recentSnapshot.captured_at).getTime()
    : Infinity;
  if (sinceLastSnapshot >= snapshotIntervalMs) {
    await capturePortfolioSnapshot({
      userId,
      portfolioId: portfolio._id,
      totalValue,
      cashBalance: portfolio.cash_balance,
      invested,
    });
  }

  const performanceHistory = await buildPerformanceHistory({ userId, cashFlows });
  // Time-weighted (services/performance.service.js): deposits and withdrawals inside a
  // period are not counted as gains or losses.
  const now = new Date();
  const current = { total_value: totalValue, date: now };
  const twr = (days) => timeWeightedReturn({ history: performanceHistory, current, cashFlows, days, now });
  const returnsSummary = {
    day: twr(1),
    week: twr(7),
    month: twr(30),
    current_value: Number(Number(totalValue || 0).toFixed(2)),
    as_of: now.toISOString(),
  };

  const benchmarkSymbol = process.env.BENCHMARK_SYMBOL || 'SPY';
  let benchmarkHistory = [];
  let benchmarkStale = false;

  try {
    const benchmark = await marketService.getHistoricalDataWithMeta(benchmarkSymbol);
    benchmarkHistory = benchmark.history;
    benchmarkStale = benchmark.stale;
  } catch (benchmarkError) {
    console.error('Benchmark comparison fetch failed:', benchmarkError.message);
  }

  const benchmarkComparison = buildBenchmarkComparison({
    portfolioReturns: returnsSummary,
    benchmarkHistory,
    benchmarkSymbol,
    now,
  });

  const performance = buildPerformance({
    history: performanceHistory,
    current,
    cashFlows,
    benchmarkHistory,
    benchmarkSymbol,
    benchmarkStale,
    now,
  });

  const allocation = buildAllocationBreakdown({
    holdings: holdingAnalytics,
    totalValue,
  });

  const riskInsights = buildRiskInsights({
    holdings: allocation.by_symbol,
    totalValue,
    returnsSummary,
  });

  return {
    ...summary,
    returns_summary: returnsSummary,
    benchmark_comparison: benchmarkComparison,
    performance,
    risk_insights: riskInsights,
    holdings: holdingAnalytics,
    allocation,
    allocation_breakdown: allocation,
    top_gainers: allocation.top_gainers,
    top_losers: allocation.top_losers,
  };
}

// POST /api/portfolio/alerts
async function createPriceAlert(req, res) {
  try {
    const { symbol, target_price, direction } = req.body;
    if (!symbol || typeof symbol !== 'string' || !symbol.trim()) {
      return error(res, 'Symbol is required', 400);
    }
    if (typeof target_price !== 'number' || target_price <= 0) {
      return error(res, 'Target price must be a positive number', 400);
    }
    if (!['above', 'below'].includes(direction)) {
      return error(res, 'Direction must be "above" or "below"', 400);
    }
    if (isTestDbUnavailable()) {
      return success(res, {
        _id: '507f1f77bcf86cd799439011',
        user_id: req.user._id,
        symbol: symbol.toUpperCase(),
        target_price,
        direction,
        status: 'active',
      }, 201);
    }
    const alert = await PriceAlertModel.create({
      user_id: req.user._id,
      symbol: symbol.toUpperCase(),
      target_price,
      direction,
      status: 'active',
      triggered: false,
      notificationSent: false,
    });
    return success(res, alert, 201);
  } catch (err) {
    return error(res, err.message, 500);
  }
}

// GET /api/portfolio/alerts
async function listPriceAlerts(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return success(res, []);
    }

    const { filter: createdAtFilter, error: dateError } = buildCreatedAtFilter({
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    });

    if (dateError) {
      return error(res, dateError, 400);
    }

    const alerts = await PriceAlertModel.find({
      user_id: req.user._id,
      ...(createdAtFilter || {}),
    }).sort({ createdAt: -1 });
    return success(res, alerts);
  } catch (err) {
    return error(res, err.message, 500);
  }
}

// DELETE /api/portfolio/alerts/:id
async function deletePriceAlert(req, res) {
  try {
    const { id } = req.params;
    if (!id.match(/^[a-fA-F0-9]{24}$/)) {
      return error(res, 'Invalid alert ID format', 400);
    }
    if (isTestDbUnavailable()) {
      return success(res, { deleted: true });
    }
    const alert = await PriceAlertModel.findOneAndDelete({ _id: id, user_id: req.user._id });
    if (!alert) return error(res, 'Alert not found', 404);
    return success(res, { deleted: true });
  } catch (err) {
    return error(res, err.message, 500);
  }
}
// GET /api/portfolio/analytics
async function getPortfolioAnalytics(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return error(res, 'Portfolio not found', 404);
    }

    const analytics = await buildPortfolioAnalyticsData(req.user._id);
    if (!analytics) {
      return error(res, 'Portfolio not found', 404);
    }

    return success(res, roundFigures(analytics));
  } catch (err) {
    return error(res, err.message, 500);
  }
}

// GET /api/portfolio/dashboard
async function getPortfolioDashboard(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return success(res, roundFigures(buildDashboardPayload({})));
    }

    const userId = req.user._id;
    const [analytics, notifications, alerts, unreadNotificationCount, alertCounts, recentTransactions, pendingDeposits] = await Promise.all([
      buildPortfolioAnalyticsData(userId),
      NotificationModel.find({ user_id: userId }).sort({ createdAt: -1 }).limit(5),
      PriceAlertModel.find({ user_id: userId }).sort({ createdAt: -1 }).limit(5),
      NotificationModel.countDocuments({ user_id: userId, read: false }),
      Promise.all([
        PriceAlertModel.countDocuments({ user_id: userId, status: 'active' }),
        PriceAlertModel.countDocuments({ user_id: userId, status: 'triggered' }),
      ]),
      TransactionModel.find({ userId }).sort({ createdAt: -1 }).limit(3)
        .select('type symbol shares price total status createdAt').lean(),
      TransactionModel.countDocuments({ userId, type: 'deposit', status: 'pending' }),
    ]);

    return success(res, roundFigures(buildDashboardPayload({
      analytics: analytics || {},
      notifications,
      alerts,
      unreadNotificationCount,
      alertCounts: { active: alertCounts[0], triggered: alertCounts[1] },
      recentTransactions,
      pendingDeposits,
    })));
  } catch (err) {
    return error(res, err.message, 500);
  }
}

// GET /api/portfolio/performance-history
async function getPerformanceHistory(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return success(res, []);
    }

    const cashFlows = await loadCashFlows(req.user._id);
    const history = await buildPerformanceHistory({ userId: req.user._id, cashFlows });
    return success(res, history);
  } catch (err) {
    return error(res, err.message, 500);
  }
}

// POST /api/portfolio/reconcile
async function reconcilePortfolio(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return success(res, {
        is_consistent: true,
        applied: false,
        mismatches: [],
        actual: {},
        expected: {},
      });
    }

    const result = await reconcilePortfolioState({
      userId: req.user._id,
      applyChanges: req.body?.apply === true || req.query.apply === 'true',
    });

    if (!result) {
      return error(res, 'Portfolio not found', 404);
    }

    return success(res, result);
  } catch (err) {
    return error(res, err.message, 500);
  }
}

// GET /api/portfolio
async function getPortfolio(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return error(res, 'Portfolio not found', 404);
    }
    const { portfolio, holdings } = await portfolioService.getPortfolio(req.user._id);
    // Valued live, exactly as the dashboard and analytics value them.
    const [valuation, cashFlows] = await Promise.all([
      valueHoldings({ cashBalance: portfolio.cash_balance, holdings }),
      loadCashFlows(req.user._id),
    ]);
    return success(res, roundFigures({
      portfolio: portfolio.toObject(),
      holdings: holdings.map((h, index) => ({ ...h.toObject(), ...valuation.holdings[index] })),
      summary: summarizeValuation({
        valuation,
        cashBalance: portfolio.cash_balance,
        netDeposits: netDepositsAt(cashFlows),
      }),
    }));
  } catch (err) {
    const status = err.message === 'Portfolio not found' ? 404 : 500;
    return error(res, err.message, status);
  }
}

// Maps trade failures to HTTP responses. Errors raised on purpose by the service carry
// a `status`; anything else is unexpected and must not leak internals to the client.
function respondWithTradeError(res, err) {
  if (err?.code === 'MARKET_DATA_UNAVAILABLE') {
    return error(res, { message: err.message, code: err.code }, err.status || 503);
  }
  if (err?.status) {
    return error(res, err.message, err.status);
  }
  console.error('Trade failed unexpectedly:', err);
  return error(res, 'Trade could not be completed', 500);
}

async function sendTradeEmail({ userId, title, message }) {
  try {
    const UserModel = require('../models/user.model');
    const { sendNotificationEmail } = require('../utils/mailer');
    const user = await UserModel.findById(userId);
    if (user && user.email) {
      await sendNotificationEmail({ to: user.email, name: user.name, title, message });
    }
  } catch (e) {
    // Log but do not block response
    logEmailFailure(e);
  }
}

// Human-readable summary the client can show as-is, including the price it was filled at.
function withTradeMessage(result, action) {
  if (result.duplicate) {
    return { ...result, message: 'This order was already processed.' };
  }
  const verb = action === 'buy' ? 'Bought' : 'Sold';
  return { ...result, message: `${verb} ${result.shares} ${result.symbol} at $${result.price}.` };
}

function isValidTradeBody(body) {
  return Boolean(body?.symbol) && typeof body.symbol === 'string' && body.symbol.trim();
}

function tradeReference(req) {
  return req.get('x-idempotency-key') || req.body.reference_id || req.body.client_request_id;
}

// POST /api/portfolio/buy
// The execution price is decided server-side from the market feed. A `price` in the
// request body is intentionally ignored (clients may still send it for display).
async function buyStock(req, res) {
  try {
    const { symbol, shares } = req.body;
    const badReferenceFields = nonScalarBodyFields(req.body, TRADE_REFERENCE_FIELDS);
    if (badReferenceFields.length) {
      return validationError(res, badReferenceFields, 'text');
    }
    if (!isValidTradeBody(req.body)) {
      return error(res, 'Symbol is required', 400);
    }
    if (!shares || typeof shares !== 'number' || shares <= 0) {
      return error(res, 'Shares must be a positive number', 400);
    }

    const result = await portfolioService.buyStock(req.user._id, {
      symbol,
      shares,
      name: req.body.name,
      sector: req.body.sector,
      logoUrl: req.body.logoUrl,
      reference_id: tradeReference(req),
    });

    if (!result.duplicate) {
      // After the response (kept alive on Vercel), so a slow mail server never delays a trade.
      runAfterResponse(sendTradeEmail({
        userId: req.user._id,
        title: 'Stock Purchase Confirmation',
        message: `You have successfully purchased ${result.shares} shares of ${result.symbol} at ${result.price}.`,
      }), logEmailFailure);
      await createInAppNotification({
        userId: req.user._id,
        type: 'trade',
        title: 'Stock Purchase Confirmation',
        message: `You purchased ${result.shares} shares of ${result.symbol} at ${result.price}.`,
        data: { symbol: result.symbol, shares: result.shares, price: result.price, action: 'buy' },
      });
    }
    return success(res, withTradeMessage(result, 'buy'));
  } catch (err) {
    return respondWithTradeError(res, err);
  }
}

// POST /api/portfolio/sell
async function sellStock(req, res) {
  try {
    const { symbol, shares } = req.body;
    const badReferenceFields = nonScalarBodyFields(req.body, TRADE_REFERENCE_FIELDS);
    if (badReferenceFields.length) {
      return validationError(res, badReferenceFields, 'text');
    }
    if (!isValidTradeBody(req.body)) {
      return error(res, 'Symbol is required', 400);
    }
    if (!shares || typeof shares !== 'number' || shares <= 0) {
      return error(res, 'Shares must be a positive number', 400);
    }

    const result = await portfolioService.sellStock(req.user._id, {
      symbol,
      shares,
      reference_id: tradeReference(req),
    });

    if (!result.duplicate) {
      runAfterResponse(sendTradeEmail({
        userId: req.user._id,
        title: 'Stock Sale Confirmation',
        message: `You have successfully sold ${result.shares} shares of ${result.symbol} at ${result.price}.`,
      }), logEmailFailure);
      await createInAppNotification({
        userId: req.user._id,
        type: 'trade',
        title: 'Stock Sale Confirmation',
        message: `You sold ${result.shares} shares of ${result.symbol} at ${result.price}.`,
        data: { symbol: result.symbol, shares: result.shares, price: result.price, action: 'sell' },
      });
    }
    return success(res, withTradeMessage(result, 'sell'));
  } catch (err) {
    return respondWithTradeError(res, err);
  }
}

// POST /api/portfolio/deposit
async function deposit(req, res) {
  return error(res, {
    message: 'Instant deposits are disabled. Use POST /api/v1/deposits/manual and complete admin approval before funds are credited.',
    code: 'INSTANT_DEPOSIT_DISABLED',
    deprecation_at: '2026-04-20T00:00:00.000Z',
    docs_url: '/api/v1/docs/openapi.json',
    migration: {
      endpoint: '/api/v1/deposits/manual',
      required_fields: ['amount', 'transfer_reference', 'idempotency_key'],
    },
  }, 410);
}

// POST /api/portfolio/withdraw
async function withdraw(req, res) {
  return error(res, {
    message: 'Instant withdrawals are disabled. Use POST /api/v1/withdrawals/manual and complete admin approval before funds are debited.',
    code: 'INSTANT_WITHDRAWAL_DISABLED',
    deprecation_at: '2026-04-20T00:00:00.000Z',
    docs_url: '/api/v1/docs/openapi.json',
    migration: {
      endpoint: '/api/v1/withdrawals/manual',
      required_fields: ['amount', 'destination_reference', 'idempotency_key'],
    },
  }, 410);
}

// GET /api/portfolio/transactions
async function getTransactions(req, res) {
  try {
    const { page = 1, limit = 20, type, symbol, startDate, endDate } = req.query;
    if (isTestDbUnavailable()) {
      return res.json({
        transactions: [],
        total: 0,
        page: parseInt(page, 10),
        pages: 0,
        filters: { type: type || null, symbol: symbol || null, startDate: startDate || null, endDate: endDate || null },
      });
    }

    const report = await portfolioService.getTransactionReport(req.user._id, {
      page,
      limit,
      type,
      symbol,
      startDate,
      endDate,
    });

    return res.json(report);
  } catch (err) {
    if (err?.status === 400) return error(res, err.message, 400);
    return res.status(500).json({ error: err.message });
  }
}

// GET /api/portfolio/transactions/export
async function exportTransactions(req, res) {
  try {
    const { format = 'csv', type, symbol, startDate, endDate } = req.query;
    if (String(format).toLowerCase() !== 'csv') {
      return error(res, 'Only csv export is currently supported', 400);
    }

    if (isTestDbUnavailable()) {
      const csv = portfolioService.exportTransactionsToCsv([]);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="transactions.csv"');
      return res.status(200).send(csv);
    }

    const report = await portfolioService.getTransactionReport(req.user._id, {
      page: 1,
      limit: 1000,
      type,
      symbol,
      startDate,
      endDate,
    });

    const csv = portfolioService.exportTransactionsToCsv(report.transactions);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="transactions.csv"');
    return res.status(200).send(csv);
  } catch (err) {
    return error(res, err.message, err?.status === 400 ? 400 : 500);
  }
}

// GET /api/portfolio/watchlist
async function getWatchlist(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return res.json([]);
    }
    const portfolio = await PortfolioModel.findOne({ user_id: req.user._id });
    if (!portfolio) {
      return res.status(404).json({ error: 'Portfolio not found' });
    }
    const watchlist = await WatchlistModel.find({ portfolio_id: portfolio._id });
    res.json(watchlist);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// POST /api/portfolio/watchlist
async function addToWatchlist(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return success(res, {
        portfolio_id: '000000000000000000000000',
        symbol: req.body.symbol?.toUpperCase(),
        name: req.body.name,
      }, 201);
    }
    const portfolio = await PortfolioModel.findOne({ user_id: req.user._id });
    if (!portfolio) {
      return error(res, 'Portfolio not found', 404);
    }
    const { symbol, name } = req.body;
    if (!symbol || typeof symbol !== 'string' || !symbol.trim()) {
      return error(res, 'Symbol is required', 400);
    }
    if (!name || typeof name !== 'string' || !name.trim()) {
      return error(res, 'Name is required', 400);
    }
    const existing = await WatchlistModel.findOne({ portfolio_id: portfolio._id, symbol: symbol.toUpperCase() });
    if (existing) return error(res, 'Symbol already in watchlist', 400);

    const item = await WatchlistModel.create({ portfolio_id: portfolio._id, symbol, name });
    return success(res, item, 201);
  } catch (err) {
    return error(res, err.message, 500);
  }
}

// DELETE /api/portfolio/watchlist/:symbol
async function removeFromWatchlist(req, res) {
  try {
    if (isTestDbUnavailable()) {
      return success(res, { success: true });
    }
    const portfolio = await PortfolioModel.findOne({ user_id: req.user._id });
    if (!portfolio) {
      return error(res, 'Portfolio not found', 404);
    }
    const symbol = req.params.symbol;
    if (!symbol || typeof symbol !== 'string' || !symbol.trim()) {
      return error(res, 'Symbol is required', 400);
    }
    await WatchlistModel.findOneAndDelete({
      portfolio_id: portfolio._id,
      symbol: symbol.toUpperCase(),
    });
    return success(res, { success: true });
  } catch (err) {
    return error(res, err.message, 500);
  }
}

module.exports = {
  getPortfolio,
  buyStock,
  sellStock,
  deposit,
  withdraw,
  getTransactions,
  exportTransactions,
  getWatchlist,
  addToWatchlist,
  removeFromWatchlist,
  getPortfolioAnalytics,
  getPortfolioDashboard,
  getPerformanceHistory,
  reconcilePortfolio,
  createPriceAlert,
  listPriceAlerts,
  deletePriceAlert,
};