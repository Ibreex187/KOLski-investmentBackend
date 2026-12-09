const mongoose = require('mongoose');
const { roundTo, roundFigures } = require('../utils/figures');

describe('roundTo', () => {
  it('rounds half away from zero, even where floating point stores the value just below', () => {
    expect(roundTo(1.005)).toBe(1.01);
    expect(roundTo(-1.005)).toBe(-1.01);
    expect(roundTo(31292.409999999996)).toBe(31292.41);
    expect(roundTo(-403.85999999999933)).toBe(-403.86);
    expect(roundTo(105.48751766368348)).toBe(105.49);
  });

  it('gives 0 for missing or non-finite values and never -0', () => {
    expect(roundTo(null)).toBe(0);
    expect(roundTo(undefined)).toBe(0);
    expect(roundTo(Infinity)).toBe(0);
    expect(Object.is(roundTo(-0.001), 0)).toBe(true);
  });
});

describe('roundFigures', () => {
  it('rounds money and percent fields at any depth, and leaves other numbers alone', () => {
    const id = new mongoose.Types.ObjectId();
    const date = new Date('2026-12-09T00:00:00Z');
    const out = roundFigures({
      summary: {
        total_value: 31248.889999999996,
        unrealized_pnl_percent: 61.50788430265492,
        change_since_last_close: null,
        unpriced_holdings: 0,
      },
      holdings: [{ _id: id, symbol: 'AAPL', shares: 1.23456789, market_value: 3966.1500000000005, created_at: date }],
      performance: {
        series: [{ date: '2026-12-09', index: 1.2345678 }],
        ranges: { '1W': { portfolio_return_percent: 9.4249 } },
        returns_summary: { day: 0.9666, week: 9.4249 },
      },
    });

    expect(out.summary).toEqual({ total_value: 31248.89, unrealized_pnl_percent: 61.51, change_since_last_close: null, unpriced_holdings: 0 });
    expect(out.holdings[0].shares).toBe(1.23456789);
    expect(out.holdings[0].market_value).toBe(3966.15);
    expect(out.holdings[0]._id).toBe(id);
    expect(out.holdings[0].created_at).toBe(date);
    expect(out.performance.series[0].index).toBe(1.2345678);
    expect(out.performance.ranges['1W'].portfolio_return_percent).toBe(9.42);
    expect(out.performance.returns_summary).toEqual({ day: 0.97, week: 9.42 });
  });
});
