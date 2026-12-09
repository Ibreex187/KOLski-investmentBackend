// The one live valuation of a portfolio's holdings, shared by GET /portfolio,
// /portfolio/dashboard and /portfolio/analytics so their numbers always agree.
//
// Every holding's quote is requested at once. A holding whose quote fails (or has no valid
// price) is valued at its average price and marked price_source: "average_cost", so the UI
// can say the price is unavailable; otherwise price_source is "market".
//
// previous_close is the last session's close (Finnhub "pc", or price - change from Alpha
// Vantage); change_since_last_close is shares x (price - previous close), null when unknown.
const validPrice = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;

function previousCloseOf(quote) {
  if (validPrice(quote?.previousClose)) return quote.previousClose;
  if (validPrice(quote?.price) && typeof quote?.change === 'number' && Number.isFinite(quote.change)) {
    const close = quote.price - quote.change;
    return close > 0 ? close : null;
  }
  return null;
}

async function valueHoldings({ cashBalance = 0, holdings = [], getQuote } = {}) {
  const quoteFor = getQuote || require('./market.service').getQuote;
  const quotes = await Promise.allSettled(holdings.map((h) => quoteFor(h.symbol)));

  let invested = 0;
  let marketValue = 0;
  const valued = holdings.map((h, index) => {
    const quote = quotes[index].status === 'fulfilled' ? quotes[index].value : null;
    const hasPrice = validPrice(quote?.price);
    const livePrice = hasPrice ? quote.price : h.average_price;
    const previousClose = hasPrice ? previousCloseOf(quote) : null;
    const cost = h.shares * h.average_price;
    const value = h.shares * livePrice;
    invested += cost;
    marketValue += value;

    return {
      symbol: h.symbol,
      name: h.name || h.symbol,
      shares: h.shares,
      average_price: h.average_price,
      live_price: livePrice,
      price_source: hasPrice ? 'market' : 'average_cost',
      previous_close: previousClose,
      change_since_last_close: previousClose === null ? null : h.shares * (livePrice - previousClose),
      sector: h.sector,
      market_value: value,
      unrealized_pnl: value - cost,
      unrealized_pnl_percent: cost > 0 ? ((value - cost) / cost) * 100 : 0,
    };
  });

  return {
    holdings: valued,
    invested,
    marketValue,
    unrealizedPnl: marketValue - invested,
    totalValue: Number(cashBalance || 0) + marketValue,
  };
}

// The headline figures, the same for GET /portfolio, the dashboard and analytics. Two
// separate measures, never combined:
//  * unrealized_pnl: market value - cost of the holdings still owned;
//  * total_return: total value (cash + holdings) - net deposits (approved deposits -
//    approved withdrawals), so it includes gains already taken from sales and is never
//    moved by adding or withdrawing cash.
function summarizeValuation({ valuation, cashBalance = 0, netDeposits = 0 }) {
  const percentOf = (amount, base) => (base > 0 ? (amount / base) * 100 : 0);
  const totalReturn = valuation.totalValue - netDeposits;
  // Change since the last close, over the holdings whose previous close is known (null when
  // none is), as a percentage of the value at that close.
  const changes = valuation.holdings.map((h) => h.change_since_last_close).filter((c) => c !== null);
  const changeSinceClose = changes.length ? changes.reduce((sum, c) => sum + c, 0) : null;
  return {
    cash_balance: Number(cashBalance || 0),
    market_value: valuation.marketValue,
    total_value: valuation.totalValue,
    invested: valuation.invested,
    unrealized_pnl: valuation.unrealizedPnl,
    unrealized_pnl_percent: percentOf(valuation.unrealizedPnl, valuation.invested),
    net_deposits: netDeposits,
    total_return: totalReturn,
    total_return_percent: percentOf(totalReturn, netDeposits),
    unpriced_holdings: valuation.holdings.filter((h) => h.price_source === 'average_cost').length,
    change_since_last_close: changeSinceClose,
    change_since_last_close_percent: changeSinceClose === null
      ? null
      : percentOf(changeSinceClose, valuation.totalValue - changeSinceClose),
  };
}

module.exports = { valueHoldings, summarizeValuation };
