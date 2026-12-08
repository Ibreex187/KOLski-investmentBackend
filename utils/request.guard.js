// Request values that reach a MongoDB filter must be plain strings or numbers.
//
// Express 4's query parser turns `?type[$ne]=x` into { type: { $ne: 'x' } } and
// `?type=a&type=b` into an array, and a JSON body can carry any object. Passed into a
// filter, such a value becomes a query operator instead of a value to match.

function isScalarValue(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function validationError(res, fields, where) {
  return res.status(400).json({
    success: false,
    message: 'Validation failed',
    errors: fields.map((field) => ({ field, message: `${field} must be a single ${where} value` })),
  });
}

// App-wide: no endpoint takes a nested or repeated query parameter, so any object or
// array in the query string is rejected before it can reach a controller.
function rejectNonScalarQuery(req, res, next) {
  const query = req.query || {};
  const badFields = Object.keys(query).filter((key) => query[key] !== undefined && !isScalarValue(query[key]));
  if (badFields.length) return validationError(res, badFields, 'query');
  return next();
}

// The named body fields, when present, must be strings or numbers. Returns the offending
// field names (empty when all are fine).
function nonScalarBodyFields(body, fields) {
  const source = body || {};
  return fields.filter((field) => source[field] !== undefined && source[field] !== null && !isScalarValue(source[field]));
}

module.exports = {
  isScalarValue,
  rejectNonScalarQuery,
  nonScalarBodyFields,
  validationError,
};
