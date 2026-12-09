const dotenv = require('dotenv');
dotenv.config({ quiet: true });
const express = require('express');
const { rejectNonScalarQuery } = require('./utils/request.guard');
const cors = require('cors');
const mongoose = require('mongoose');

mongoose.set('bufferCommands', false);
mongoose.set('bufferTimeoutMS', 1000);

const authRoutes = require('./routes/auth.route.js');
const portfolioRoutes = require('./routes/portfolio.route.js');
const depositRoutes = require('./routes/deposit.route.js');
const withdrawalRoutes = require('./routes/withdrawal.route.js');
const marketRoutes = require('./routes/market.route.js');
const notificationRoutes = require('./routes/notification.route.js');
const adminRoutes = require('./routes/admin.route.js');
const cronRoutes = require('./routes/cron.route.js');
const demoRoutes = require('./routes/demo.route.js');
const { getQuoteProvider } = require('./services/market.service');
const openApiSpec = require('./docs/openapi.json');

// Add both with and without 'www' for frontend CORS
const DEFAULT_ALLOWED_ORIGINS = [
  'https://kolskinv.vercel.app',
  'https://www.kolskinv.vercel.app'
];

function normalizeOrigin(value) {
  if (!value || typeof value !== 'string') return '';
  // Remove protocol, trailing slash, lowercase, and www. for comparison
  let origin = value.trim().replace(/^['"]|['"]$/g, '').replace(/\/$/, '').toLowerCase();
  // Remove trailing slash if present
  if (origin.endsWith('/')) origin = origin.slice(0, -1);
  // Remove www. for comparison
  origin = origin.replace('://www.', '://');
  return origin;
}

function buildAllowedOrigins() {
  const isDev = process.env.NODE_ENV !== 'production';

  const fromEnv = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => normalizeOrigin(origin))
    .filter(Boolean);

  const base = fromEnv.length > 0 ? fromEnv : DEFAULT_ALLOWED_ORIGINS.map(normalizeOrigin);

  if (isDev) {
    return Array.from(new Set([
      ...base,
      'http://localhost:3000',
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:5173'
    ].map(normalizeOrigin)));
  }

  return Array.from(new Set(base));
}

const allowedOrigins = buildAllowedOrigins();
console.log('Allowed CORS origins:', allowedOrigins);
function isAllowedOrigin(origin) {
  const normalizedOrigin = normalizeOrigin(origin);
  const allowed = allowedOrigins.includes(normalizedOrigin);
  if (!allowed) {
    console.warn('Blocked CORS origin:', origin, '| Normalized:', normalizedOrigin);
    console.warn('Allowed origins:', allowedOrigins);
  }
  return allowed;
}

const allowedMethods = (process.env.CORS_ALLOWED_METHODS || 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

const allowedHeaders = (process.env.CORS_ALLOWED_HEADERS || 'Content-Type,Authorization')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

const corsOptions = {
  origin(origin, callback) {
    // Allow server-to-server calls and local tools with no Origin header.
    if (!origin) {
      return callback(null, true);
    }

    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }

    console.warn('CORS blocked for origin:', origin);
    const corsError = new Error('CORS origin not allowed');
    corsError.status = 403;
    corsError.code = 'CORS_ORIGIN_NOT_ALLOWED';
    return callback(corsError);
  },
  credentials: true,
  methods: allowedMethods,
  allowedHeaders,
  optionsSuccessStatus: 204
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);

// Middleware
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  next();
});
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
// Query values must be single strings: blocks `?field[$op]=...` operator injection app-wide.
app.use(rejectNonScalarQuery);

// Routes
// app.use((req, res, next) => {
//   console.log('--- Incoming request:', req.method, req.url);
//   next();
// });

app.get('/api/v1/docs/openapi.json', (req, res) => {
  res.status(200).json(openApiSpec);
});

app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    name: 'Investment App API',
    status: 'online',
    docs: '/api/v1/docs/openapi.json',
    health: '/health'
  });
});

app.use('/api/v1', authRoutes);
app.use('/api/v1', depositRoutes);
app.use('/api/v1', withdrawalRoutes);
app.use('/api/v1/portfolio', portfolioRoutes);
app.use('/api/v1/market', marketRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/internal/cron', cronRoutes);
app.use('/api/v1', demoRoutes);

// Health check endpoint. `quotes` names the configured live-quote provider ("finnhub" when
// FINNHUB_API_KEY is set, else "alphavantage"); it never reveals a key.
app.get('/health', (req, res) => {
  const databaseConnected = mongoose.connection.readyState === 1;

  res.status(200).json({
    status: databaseConnected ? 'ok' : 'degraded',
    services: {
      database: databaseConnected ? 'connected' : 'disconnected',
      quotes: getQuoteProvider(),
    },
  });
});

// 404 handler
app.use((req, res, next) => {
  res.status(404).json({ error: 'Not found' });
});

// Error handler
// Error handler
app.use((err, req, res, next) => {
  if (err && err.code === 'CORS_ORIGIN_NOT_ALLOWED') {
    return res.status(403).json({
      success: false,
      error: 'CORS_ORIGIN_NOT_ALLOWED',
      message: 'Request origin is not allowed'
    });
  }

  console.error('Error handler caught:', err);
  res.status(500).json({
    error: err.message || 'Internal server error',
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
  });
});
module.exports = app;