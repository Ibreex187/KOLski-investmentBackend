const mongoose = require('mongoose');
const PortfolioSnapshotModel = require('../models/portfolio.snapshot.model');
const { netDepositsAt } = require('./cash.flows');

const RETURN_PERIODS = {
  day: 1,
  week: 7,
  month: 30,
};

function roundTo(value, decimals = 2) {
  return Number(Number(value || 0).toFixed(decimals));
}

function calculateReturnPercent(currentValue, previousValue) {
  const current = Number(currentValue || 0);
  const previous = Number(previousValue || 0);

  if (previous <= 0) {
    return 0;
  }

  return roundTo(((current - previous) / previous) * 100);
}

function normalizeSeries(history = [], valueKey = 'total_value') {
  const fallbackValueKey = valueKey === 'close' ? 'total_value' : 'close';

  return [...history]
    .map((point) => {
      const rawDate = point.captured_at || point.date || point.createdAt;
      const date = new Date(rawDate);
      const rawValue = point[valueKey] ?? point[fallbackValueKey] ?? point.value;
      const value = Number(rawValue);

      if (Number.isNaN(date.getTime()) || !Number.isFinite(value)) {
        return null;
      }

      return { date, value };
    })
    .filter(Boolean)
    .sort((a, b) => a.date - b.date);
}

function findReferenceValue(points, cutoffDate) {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    if (points[index].date <= cutoffDate) {
      return points[index].value;
    }
  }

  return null;
}

function buildAllocationBreakdown({ holdings = [], totalValue = 0 } = {}) {
  const safeTotalValue = Number(totalValue || 0);

  const bySymbol = holdings
    .map((holding) => ({
      symbol: holding.symbol,
      sector: holding.sector || 'Uncategorized',
      market_value: roundTo(holding.market_value),
      allocation_percent: safeTotalValue > 0 ? roundTo((holding.market_value / safeTotalValue) * 100) : 0,
      unrealized_pnl: roundTo(holding.unrealized_pnl),
      unrealized_pnl_percent: roundTo(holding.unrealized_pnl_percent),
    }))
    .sort((a, b) => b.market_value - a.market_value);

  const sectorMap = new Map();
  for (const holding of holdings) {
    const sector = holding.sector || 'Uncategorized';
    const current = sectorMap.get(sector) || { sector, market_value: 0 };
    current.market_value += Number(holding.market_value || 0);
    sectorMap.set(sector, current);
  }

  const bySector = [...sectorMap.values()]
    .map((item) => ({
      sector: item.sector,
      market_value: roundTo(item.market_value),
      allocation_percent: safeTotalValue > 0 ? roundTo((item.market_value / safeTotalValue) * 100) : 0,
    }))
    .sort((a, b) => b.market_value - a.market_value);

  const topGainers = [...bySymbol]
    .filter((item) => item.unrealized_pnl >= 0)
    .sort((a, b) => b.unrealized_pnl - a.unrealized_pnl)
    .slice(0, 3);

  const topLosers = [...bySymbol]
    .filter((item) => item.unrealized_pnl < 0)
    .sort((a, b) => a.unrealized_pnl - b.unrealized_pnl)
    .slice(0, 3);

  return {
    by_symbol: bySymbol,
    by_sector: bySector,
    top_gainers: topGainers,
    top_losers: topLosers,
  };
}

function buildReturnsSummary({ history = [], currentValue, now = new Date(), valueKey = 'total_value' } = {}) {
  const normalizedHistory = normalizeSeries(history, valueKey);
  const resolvedCurrentValue = Number(
    currentValue ?? normalizedHistory[normalizedHistory.length - 1]?.value ?? 0
  );

  const summary = {
    day: 0,
    week: 0,
    month: 0,
    current_value: roundTo(resolvedCurrentValue),
    as_of: new Date(now).toISOString(),
  };

  for (const [period, days] of Object.entries(RETURN_PERIODS)) {
    const cutoffDate = new Date(now);
    cutoffDate.setUTCDate(cutoffDate.getUTCDate() - days);

    const referenceValue = findReferenceValue(normalizedHistory, cutoffDate);
    summary[period] = referenceValue === null
      ? 0
      : calculateReturnPercent(resolvedCurrentValue, referenceValue);
  }

  return summary;
}

// portfolioReturns ({ day, week, month }), when given, is used as is (the dashboard passes
// time-weighted returns); otherwise they are worked out from portfolioHistory.
function buildBenchmarkComparison({
  portfolioHistory = [],
  currentPortfolioValue = 0,
  portfolioReturns: givenPortfolioReturns,
  benchmarkHistory = [],
  benchmarkSymbol = 'SPY',
  now = new Date(),
} = {}) {
  const portfolioReturns = givenPortfolioReturns || buildReturnsSummary({
    history: portfolioHistory,
    currentValue: currentPortfolioValue,
    now,
    valueKey: 'total_value',
  });

  const normalizedBenchmarkHistory = normalizeSeries(benchmarkHistory, 'close');
  const currentBenchmarkValue = normalizedBenchmarkHistory[normalizedBenchmarkHistory.length - 1]?.value ?? 0;
  const benchmarkReturns = buildReturnsSummary({
    history: benchmarkHistory,
    currentValue: currentBenchmarkValue,
    now,
    valueKey: 'close',
  });

  return {
    benchmark_symbol: benchmarkSymbol,
    as_of: new Date(now).toISOString(),
    day: {
      portfolio_return_percent: portfolioReturns.day,
      benchmark_return_percent: benchmarkReturns.day,
      alpha_percent: roundTo(portfolioReturns.day - benchmarkReturns.day),
    },
    week: {
      portfolio_return_percent: portfolioReturns.week,
      benchmark_return_percent: benchmarkReturns.week,
      alpha_percent: roundTo(portfolioReturns.week - benchmarkReturns.week),
    },
    month: {
      portfolio_return_percent: portfolioReturns.month,
      benchmark_return_percent: benchmarkReturns.month,
      alpha_percent: roundTo(portfolioReturns.month - benchmarkReturns.month),
    },
  };
}

function buildRiskInsights({ holdings = [], totalValue = 0, returnsSummary = {} } = {}) {
  const safeTotalValue = Number(totalValue || 0);
  const normalizedHoldings = holdings.map((holding) => ({
    ...holding,
    allocation_percent: Number(
      holding.allocation_percent
      ?? (safeTotalValue > 0 ? (Number(holding.market_value || 0) / safeTotalValue) * 100 : 0)
    ),
  }));

  const largestHolding = [...normalizedHoldings]
    .sort((a, b) => b.allocation_percent - a.allocation_percent)[0];

  const sectorExposure = normalizedHoldings.reduce((map, holding) => {
    const sector = holding.sector || 'Uncategorized';
    map[sector] = (map[sector] || 0) + Number(holding.allocation_percent || 0);
    return map;
  }, {});

  const sectorLeaders = Object.entries(sectorExposure)
    .sort((a, b) => b[1] - a[1]);

  const concentrationWarnings = [];
  if (largestHolding && largestHolding.allocation_percent >= 25) {
    concentrationWarnings.push(
      `${largestHolding.symbol} accounts for ${roundTo(largestHolding.allocation_percent)}% of the portfolio, which is above the recommended single-asset limit.`
    );
  }

  if (sectorLeaders[0] && sectorLeaders[0][1] >= 40) {
    concentrationWarnings.push(
      `${sectorLeaders[0][0]} exposure is ${roundTo(sectorLeaders[0][1])}% of the portfolio, indicating elevated sector concentration.`
    );
  }

  const diversificationScore = largestHolding
    ? Math.max(0, Math.min(100, roundTo(100 - largestHolding.allocation_percent, 0)))
    : 100;

  const dailySwing = Math.abs(Number(returnsSummary.day || 0));
  const weeklySwing = Math.abs(Number(returnsSummary.week || 0));
  const monthlySwing = Math.abs(Number(returnsSummary.month || 0));

  let volatilityLevel = 'low';
  if (dailySwing >= 3 || weeklySwing >= 8 || monthlySwing >= 12) {
    volatilityLevel = 'high';
  } else if (dailySwing >= 1.5 || weeklySwing >= 4 || monthlySwing >= 8) {
    volatilityLevel = 'medium';
  }

  const riskFlags = [];
  if (volatilityLevel === 'high') {
    riskFlags.push('Portfolio volatility is elevated based on recent return swings.');
  }
  if (diversificationScore < 50) {
    riskFlags.push('Diversification score is low, suggesting the portfolio is too concentrated.');
  }
  if (!riskFlags.length) {
    riskFlags.push('Risk profile is currently within a moderate range.');
  }

  return {
    diversification_score: diversificationScore,
    volatility_level: volatilityLevel,
    concentration_warnings: concentrationWarnings,
    top_sector_exposure: sectorLeaders[0]
      ? {
          sector: sectorLeaders[0][0],
          allocation_percent: roundTo(sectorLeaders[0][1]),
        }
      : null,
    top_asset_exposure: largestHolding
      ? {
          symbol: largestHolding.symbol,
          allocation_percent: roundTo(largestHolding.allocation_percent),
        }
      : null,
    risk_flags: riskFlags,
  };
}

function buildRecommendationCards({ analytics = {}, alerts = [] } = {}) {
  const cards = [];
  const riskInsights = analytics.risk_insights || {};
  const returnsSummary = analytics.returns_summary || {};
  const benchmarkComparison = analytics.benchmark_comparison || {};
  const monthAlpha = Number(benchmarkComparison.month?.alpha_percent || 0);

  if (Array.isArray(riskInsights.concentration_warnings) && riskInsights.concentration_warnings.length > 0) {
    cards.push({
      type: 'risk',
      priority: 'high',
      title: 'Rebalancing suggested',
      message: riskInsights.concentration_warnings[0],
      action: 'Review allocation and consider reducing concentration.',
    });
  }

  if (riskInsights.volatility_level === 'high') {
    cards.push({
      type: 'risk',
      priority: 'high',
      title: 'Volatility alert',
      message: 'Recent portfolio swings are elevated compared with the current diversification profile.',
      action: 'Check top movers and consider adding downside alerts.',
    });
  }

  if (monthAlpha > 0) {
    cards.push({
      type: 'performance',
      priority: 'positive',
      title: 'Outperforming benchmark',
      message: `Your portfolio is ahead of ${benchmarkComparison.benchmark_symbol || 'the benchmark'} by ${roundTo(monthAlpha)}% this month.`,
      action: 'Track whether the outperformance remains consistent over the next few weeks.',
    });
  }

  if (Number(returnsSummary.month || 0) < 0) {
    cards.push({
      type: 'performance',
      priority: 'medium',
      title: 'Monthly drawdown observed',
      message: `Your portfolio is down ${roundTo(Math.abs(returnsSummary.month || 0))}% over the last month.`,
      action: 'Review underperforming holdings and confirm they still match your strategy.',
    });
  }

  if ((alerts || []).filter((alert) => alert.status === 'active').length === 0) {
    cards.push({
      type: 'automation',
      priority: 'medium',
      title: 'Add protection alerts',
      message: 'You do not currently have any active price alerts on your portfolio.',
      action: 'Set alerts on major holdings to automate downside and breakout monitoring.',
    });
  }

  if (!cards.length) {
    cards.push({
      type: 'summary',
      priority: 'info',
      title: 'Portfolio on track',
      message: 'Current analytics do not show any urgent action items.',
      action: 'Keep monitoring your dashboard for new opportunities or risk changes.',
    });
  }

  return cards;
}

function buildDashboardPayload({
  analytics = {},
  notifications = [],
  alerts = [],
  unreadNotificationCount,
  alertCounts,
  recentTransactions = [],
  pendingDeposits = 0,
} = {}) {
  const unreadCount = Number(
    unreadNotificationCount
    ?? notifications.filter((notification) => !notification.read).length
    ?? 0
  );

  // Exact counts when given; otherwise counted from the recent alerts passed in.
  const activeAlerts = alertCounts?.active ?? alerts.filter((alert) => alert.status === 'active').length;
  const triggeredAlerts = alertCounts?.triggered
    ?? alerts.filter((alert) => alert.status === 'triggered' || alert.triggered).length;
  const totalValue = Number(analytics.total_value || 0);
  const recommendationCards = buildRecommendationCards({ analytics, alerts });

  return {
    summary: {
      cash_balance: roundTo(analytics.cash_balance),
      total_value: roundTo(analytics.total_value),
      invested: roundTo(analytics.invested),
      market_value: roundTo(analytics.market_value),
      unrealized_pnl: roundTo(analytics.unrealized_pnl),
      unrealized_pnl_percent: roundTo(analytics.unrealized_pnl_percent),
      net_deposits: roundTo(analytics.net_deposits),
      total_return: roundTo(analytics.total_return),
      total_return_percent: roundTo(analytics.total_return_percent),
      unpriced_holdings: analytics.unpriced_holdings || 0,
      change_since_last_close: analytics.change_since_last_close == null ? null : roundTo(analytics.change_since_last_close),
      change_since_last_close_percent: analytics.change_since_last_close_percent == null
        ? null
        : roundTo(analytics.change_since_last_close_percent),
      unread_notifications: unreadCount,
      active_alerts: activeAlerts,
      triggered_alerts: triggeredAlerts,
    },
    performance: {
      returns_summary: analytics.returns_summary || {
        day: 0,
        week: 0,
        month: 0,
      },
      benchmark_comparison: analytics.benchmark_comparison || {
        benchmark_symbol: process.env.BENCHMARK_SYMBOL || 'SPY',
      },
      // Chart series and 1W / 1M / 3M / 1Y / All returns (services/performance.service.js).
      ranges: analytics.performance?.ranges || null,
      series: analytics.performance?.series || [],
      benchmark: analytics.performance?.benchmark || null,
    },
    allocation: analytics.allocation_breakdown || analytics.allocation || {
      by_symbol: [],
      by_sector: [],
      top_gainers: [],
      top_losers: [],
    },
    top_movers: {
      gainers: analytics.top_gainers || analytics.allocation_breakdown?.top_gainers || [],
      losers: analytics.top_losers || analytics.allocation_breakdown?.top_losers || [],
    },
    risk: analytics.risk_insights || {
      diversification_score: 100,
      volatility_level: 'low',
      concentration_warnings: [],
      risk_flags: [],
    },
    // Each holding valued live, largest first, with its share of total value.
    holdings: (analytics.holdings || [])
      .map((holding) => ({
        symbol: holding.symbol,
        name: holding.name || holding.symbol,
        shares: holding.shares,
        average_price: roundTo(holding.average_price),
        live_price: roundTo(holding.live_price),
        price_source: holding.price_source,
        market_value: roundTo(holding.market_value),
        unrealized_pnl: roundTo(holding.unrealized_pnl),
        unrealized_pnl_percent: roundTo(holding.unrealized_pnl_percent),
        weight_percent: totalValue > 0 ? roundTo((holding.market_value / totalValue) * 100) : 0,
      }))
      .sort((a, b) => b.market_value - a.market_value),
    recent_transactions: recentTransactions.map((tx) => ({
      type: tx.type,
      symbol: tx.symbol,
      shares: tx.shares ?? null,
      price: tx.price ?? null,
      total: roundTo(tx.total),
      status: tx.status || 'completed',
      created_at: tx.createdAt,
    })),
    funding: { pending_deposits: pendingDeposits },
    recommendations: recommendationCards,
    alerts: {
      active_count: activeAlerts,
      triggered_count: triggeredAlerts,
      recent: alerts.slice(0, 5),
    },
    notifications: {
      unread_count: unreadCount,
      recent: notifications.slice(0, 5),
    },
  };
}

// Snapshots, oldest first. Each point also carries net_deposits as of its date and
// total_return (total value - net deposits) when cash flows are given.
async function buildPerformanceHistory({ userId, snapshots, cashFlows } = {}) {
  let snapshotList = snapshots;

  if (!snapshotList) {
    if (!userId) {
      throw new Error('userId is required when snapshots are not provided');
    }

    if (mongoose.connection.readyState !== 1 && !PortfolioSnapshotModel.find?._isMockFunction) {
      return [];
    }

    const query = PortfolioSnapshotModel.find({ user_id: userId });
    snapshotList = typeof query.sort === 'function'
      ? await query.sort({ captured_at: 1 })
      : await query;
  }

  return [...snapshotList]
    .sort((a, b) => new Date(a.captured_at) - new Date(b.captured_at))
    .map((snapshot) => {
      const point = {
        date: new Date(snapshot.captured_at).toISOString(),
        total_value: snapshot.total_value,
        cash_balance: snapshot.cash_balance,
        invested: snapshot.invested,
      };
      if (cashFlows) {
        point.net_deposits = roundTo(netDepositsAt(cashFlows, snapshot.captured_at));
        point.total_return = roundTo(snapshot.total_value - point.net_deposits);
      }
      return point;
    });
}

async function capturePortfolioSnapshot({ userId, portfolioId, totalValue, cashBalance, invested }) {
  if (!userId || !portfolioId) {
    throw new Error('userId and portfolioId are required');
  }

  if (mongoose.connection.readyState !== 1 && !PortfolioSnapshotModel.create?._isMockFunction) {
    return null;
  }

  return PortfolioSnapshotModel.create({
    user_id: userId,
    portfolio_id: portfolioId,
    total_value: totalValue,
    cash_balance: cashBalance,
    invested,
    captured_at: new Date(),
  });
}

module.exports = {
  buildAllocationBreakdown,
  buildReturnsSummary,
  buildBenchmarkComparison,
  buildRiskInsights,
  buildRecommendationCards,
  buildDashboardPayload,
  buildPerformanceHistory,
  capturePortfolioSnapshot,
};
