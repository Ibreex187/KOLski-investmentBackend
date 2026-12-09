// Rounding for money and percentages in API responses: one place, 2 decimals.
//
// roundTo rounds half away from zero and is safe for values like 1.005 that binary floating
// point stores just below the half (toFixed would give 1.00).
// roundFigures walks a response payload and rounds every money field and every *_percent
// field. Share counts, the chart's index, counts and anything that is not a plain object or
// array (ObjectIds, dates, Mongoose documents) are left alone.

const MONEY_KEYS = new Set([
  'amount',
  'average_price',
  'cash_balance',
  'change_since_last_close',
  'close',
  'current_value',
  'invested',
  'live_price',
  'market_value',
  'net_deposits',
  'previous_close',
  'price',
  'realized_pnl',
  'target_price',
  'total',
  'total_deposited',
  'total_return',
  'total_value',
  'total_withdrawn',
  'triggeredPrice',
  'unrealized_pnl',
]);

// Percent fields that do not end in _percent: the day / week / month returns.
const PERCENT_KEYS = new Set(['day', 'week', 'month']);

const isFigureKey = (key) => MONEY_KEYS.has(key) || PERCENT_KEYS.has(key) || key.endsWith('_percent');

function roundTo(value, decimals = 2) {
  const number = Number(value || 0);
  if (!Number.isFinite(number)) return 0;
  const factor = 10 ** decimals;
  const rounded = (Math.sign(number) * Math.round(Math.abs(number) * factor + 1e-9)) / factor;
  return rounded || 0; // no -0
}

const isPlainObject = (value) => {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

function roundFigures(value, key = '') {
  if (Array.isArray(value)) return value.map((item) => roundFigures(item, key));
  if (isPlainObject(value)) {
    const out = {};
    for (const [childKey, child] of Object.entries(value)) out[childKey] = roundFigures(child, childKey);
    return out;
  }
  if (typeof value === 'number' && Number.isFinite(value) && isFigureKey(key)) return roundTo(value);
  return value;
}

module.exports = { roundTo, roundFigures, MONEY_KEYS };
