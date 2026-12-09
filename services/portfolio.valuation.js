// The one live valuation of a portfolio's holdings, shared by GET /portfolio,
// /portfolio/dashboard and /portfolio/analytics so their numbers always agree.
//
// Every holding's quote is requested at once. A holding whose quote fails (or has no valid
// price) is valued at its average price and marked price_source: "average_cost", so the UI
// can say the price is unavailable; otherwise price_source is "market".

async function valueHoldings({ cashBalance = 0, holdings = [], getQuote } = {}) {
  const quoteFor = getQuote || require('./market.service').getQuote;
  const quotes = await Promise.allSettled(holdings.map((h) => quoteFor(h.symbol)));

  let invested = 0;
  let marketValue = 0;
  const valued = holdings.map((h, index) => {
    const quote = quotes[index].status === 'fulfilled' ? quotes[index].value : null;
    const hasPrice = typeof quote?.price === 'number' && Number.isFinite(quote.price) && quote.price > 0;
    const livePrice = hasPrice ? quote.price : h.average_price;
    const cost = h.shares * h.average_price;
    const value = h.shares * livePrice;
    invested += cost;
    marketValue += value;

    return {
      symbol: h.symbol,
      shares: h.shares,
      average_price: h.average_price,
      live_price: livePrice,
      price_source: hasPrice ? 'market' : 'average_cost',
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

module.exports = { valueHoldings };
