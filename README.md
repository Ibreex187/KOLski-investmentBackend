# KOLski Backend

Express + MongoDB API for [KOLski](https://github.com/Ibreex187/KOLski-investmentapp)
([live demo](https://kolskinv.vercel.app)) — a simulated investing app: server-priced
trades, an admin-reviewed deposit/withdrawal queue, scheduled price alerts, and a
shared no-signup demo account. This README documents the backend specifically; see the
[client repo](https://github.com/Ibreex187/KOLski-investmentapp#readme) for
screenshots, features, and the overall pitch.

[![CI](https://github.com/Ibreex187/KOLski-investmentBackend/actions/workflows/ci.yml/badge.svg)](https://github.com/Ibreex187/KOLski-investmentBackend/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

This is a fake-money simulation. No real trades, deposits, or withdrawals occur, and
`REAL_MONEY_TODO.md`/`PRODUCTION_AUTH_PLAN.md` (gitignored) track what real-money
handling would still require — this project stops well short of that.

## Setup

1. Copy `.env.example` to `.env`.
2. Set `DATABASE_URI` and `JWT_SECRET`. The server will not start without `JWT_SECRET`, and in production it rejects placeholder values such as `change-me`.
3. Add `FINNHUB_API_KEY` (free plan, 60 calls a minute) for live quotes and `ALPHA_VANTAGE_KEY` for symbol search, daily history, and quotes when there is no Finnhub key or a Finnhub request fails (429, 5xx, timeout). The Finnhub key is sent in the `X-Finnhub-Token` header, never in a URL. Finnhub calls are kept under `FINNHUB_MAX_CALLS_PER_MINUTE` (default 50) across all instances; over it, quotes come from the cache or answer `503`. Each quote says which provider served it (`provider: "finnhub"` or `"alphavantage"`). Without a working provider (no key, or down, or rate limited) market endpoints return `503 MARKET_DATA_UNAVAILABLE` and trades are refused; the app never invents prices. For a demo without a key, set `ALLOW_DEMO_MARKET_DATA=true` to get fixed data labelled `source: "demo"`.
4. Run `npm install`.

Market data is cached in MongoDB, in the `market_cache` collection ([utils/market.cache.js](utils/market.cache.js)), shared by every serverless instance; there is no Redis. Each entry is served without a provider call while fresh, and kept longer (a TTL index deletes it after that) so it can be served with `"stale": true` when the provider fails:

| Data | Fresh for | Kept | Served stale when the provider fails |
|---|---|---|---|
| Quotes (Finnhub, or Alpha Vantage fallback) | `QUOTE_CACHE_SECONDS` (default 60) | 1 day | only if under 15 minutes old; never for trades or alerts |
| Symbol search, per normalised query (trimmed, lower case, single spaces) | `SEARCH_CACHE_SECONDS` (default 86400, 24 hours) | 7 days | any copy; empty results are not cached |
| Daily history | `HISTORY_CACHE_SECONDS` (default 21600, 6 hours) | 7 days | any copy |

Quote, search and history responses carry `cache` (`"hit"`: no provider call, or `"miss"`), `stale` and `fetchedAt`. A trade or alert never acts on a stale quote: it answers `503` instead. With no copy at all, a failed provider still means `503`. Without a database connection the cache is skipped.
MongoDB is required for full functionality, but `npm run dev` now defaults to a degraded startup mode when Atlas is unreachable so local work on health/docs or non-DB changes is not blocked.

## Run

- `npm run dev` starts the Windows-safe development launcher that cleans up stale repo Node processes before starting nodemon.
- `npm run dev:plain` starts nodemon directly without the cleanup wrapper.
- `npm start` starts the server once.

If you want development startup to fail fast when MongoDB is unavailable, run `set ALLOW_START_WITHOUT_DB=false` before `npm run dev` on Windows or set the variable in your shell/session.

The default health endpoint is `GET /health`.

## Deploy To Vercel

This backend is configured to run on Vercel using the serverless handler at `api/index.js` and route rewrites from `vercel.json`.

1. Import this `server` project into Vercel.
2. Set the framework preset to `Other`.
3. Keep Root Directory as this backend folder.
4. Add required environment variables in Vercel Project Settings:
	- `DATABASE_URI`
	- `JWT_SECRET`
5. Add recommended environment variables:
	- `NODE_ENV=production`
	- `TRUST_PROXY=true`
	- `ALLOWED_ORIGINS=https://kolskinv.vercel.app`
	- `CORS_ALLOWED_METHODS=GET,POST,PUT,PATCH,DELETE,OPTIONS`
	- `CORS_ALLOWED_HEADERS=Content-Type,Authorization`
	- `FINNHUB_API_KEY` (live quotes)
	- `ALPHA_VANTAGE_KEY` (search, history, quote fallback)
	- `QUOTE_CACHE_SECONDS`, `SEARCH_CACHE_SECONDS`, `HISTORY_CACHE_SECONDS` (optional; defaults 60, 86400, 21600)
6. Deploy.

After deployment, test these endpoints:

- `GET /health`
- `GET /api/v1/docs/openapi.json`
- `POST /api/v1/login`

If your frontend is on another domain, ensure CORS policy allows that origin.
You can allow multiple origins with a comma-separated list, for example:

`ALLOWED_ORIGINS=https://kolskinv.vercel.app,https://your-staging-frontend.vercel.app`

Current CORS behavior:

- `credentials: true` is enabled for browser auth flows.
- Origins are allowlist-only.
- Methods and headers are explicitly controlled by `CORS_ALLOWED_METHODS` and `CORS_ALLOWED_HEADERS`.

## Demo mode

A single shared, seeded account anyone can try instantly, with no registration: `POST /api/v1/demo/login` takes no credentials and logs the caller straight into it (rate limited per IP). It behaves exactly like a normal account (real JWT session, refresh, logout, sessions list) so it genuinely exercises the app, just with fake starting data: 5 holdings across sectors, ~45 days of trade/deposit/withdrawal history, a performance chart, notifications, a watchlist, and one active and one already-triggered price alert.

Because it is shared, `GET|POST /api/v1/internal/cron/reset-demo` (same `CRON_SECRET` auth as the alert cron above) wipes and reseeds it once a day, via [reset-demo.yml](.github/workflows/reset-demo.yml) at 06:00 UTC as the primary scheduler and a `vercel.json` daily cron at 06:15 UTC as the fallback (15 minutes later, so it finds the price history the first run cached) — same setup as price alerts, see above. Set `DEMO_ACCOUNT_EMAIL`/`DEMO_ACCOUNT_USERNAME` to change the account identity; both default to sensible values if unset.

Notes:

- The seed data is generated by *replaying* a fixed script of trades through the same weighted-average-cost math `buyStock`/`sellStock` use, rather than hand-typed numbers, so it can never be internally inconsistent (shares, average price, cash, and realized P&L always agree with each other).
- Prices are real ([services/demo.prices.js](services/demo.prices.js)): each scripted trade fills at the stock's real daily close on its trade date (moved to the next trading day when the scripted day is a weekend or holiday), and each daily snapshot values the holdings at that day's close; today's snapshot uses the live quote, so the chart ends at the value the dashboard shows. Closes come from Alpha Vantage `TIME_SERIES_DAILY` through the 6-hour history cache. To stay inside the provider's 5 calls a minute and the 10-second function limit, a reset uses cached history first, makes at most 5 calls (the five stocks, in one burst; SPY only with a spare call, to warm the dashboard's benchmark), and stops waiting after 4 seconds. A stock whose history is missing, too short, too old or late keeps its scripted prices and path (logged as `Demo seed: using scripted prices for TSLA (reason).`); the reset itself never fails for lack of history. If real prices would ever overdraw the scripted deposits, the whole seed keeps the scripted prices.
- `user.isDemo` is `true` only for this account (returned by `/login`, `/me`, and `/demo/login`), so a client can show a "you're in demo mode" banner.
- The reset is not lock-protected against overlapping runs the way trading is — it is a low-stakes, self-healing, idempotent wipe-and-reseed of one account holding no real money, not a place worth the same amount of engineering as user funds. The one race that *would* be user-visible — several visitors' first-ever "Try Demo" click racing to create the account — is handled: exactly one of them seeds it, the rest wait briefly for that to finish.

## Price alerts on Vercel (scheduled checks)

Serverless functions have no background timers, so alerts are checked by an external scheduler calling a secured endpoint, `GET|POST /api/v1/internal/cron/check-alerts`. (On a normal long-running server, `npm start` still runs the built-in timer.)

Setup:

1. Generate a secret: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. In Vercel, set `CRON_SECRET` to it and redeploy. Until it is set the endpoint answers `503` (it is never open).
3. Schedulers, from primary to last resort:
   - **cron-job.org** (primary, configured outside this repo): `POST` every 15 minutes during US trading hours with the header `Authorization: Bearer <CRON_SECRET>`.
   - **GitHub Actions** (backup): [check-alerts.yml](.github/workflows/check-alerts.yml) runs `*/30 13-21 * * 1-5` (every 30 minutes, 13:00-21:30 UTC, weekdays). It needs two repository secrets: `API_BASE_URL` (your backend URL, no trailing slash) and `CRON_SECRET` (the same value).
   - **Vercel Cron** (end-of-day sweep): `vercel.json` runs `30 20 * * 1-5` (20:30 UTC on weekdays). The free Hobby plan allows at most one run a day per cron.

Behaviour worth knowing:

- Overlapping runs are safe: each alert is claimed with a conditional update, so it notifies once however many runs race.
- A run that starts within `ALERT_MIN_RUN_GAP_MINUTES` (default 10) of the previous one returns `skippedReason: "recent_run"`, so the backup schedulers cost nothing while the primary works.
- Outside US market hours (09:30-16:45 New York time, Monday to Friday; the extra 45 minutes catch the closing price) a run makes no market-data call and returns `skippedReason` `weekend`, `before_open` or `after_close`. Undelivered notifications are still retried. Exchange holidays are not modelled; on a holiday the quote is the previous close, so nothing fires wrongly.
- Two modes, reported in the summary as `quoteProvider` and `mode`:
  - **`finnhub`, `every_run`** (when `FINNHUB_API_KEY` is set): every run checks every distinct active symbol, up to `ALERT_MAX_SYMBOLS_PER_RUN` (default 50 in this mode), with no daily budget and no pacing. Alert quotes never fall back to Alpha Vantage, so a Finnhub outage cannot spend its daily quota; failed symbols are listed in `failedSymbols` and retried next run. Production runs this way, so with cron-job.org every symbol is checked every 15 minutes; the app's Alerts page and landing page say "Prices are checked every 15 minutes during US trading hours." (client `src/content/alertSchedule.js`). If production ever loses the Finnhub key, change that copy back.
  - **`alphavantage`, `paced`** (no Finnhub key): the rest of this list.
- The free market API (Alpha Vantage) allows about 25 calls a day, shared with every user quote and trade. Every real Alpha Vantage call (cache misses only) is counted per UTC day in the database; Finnhub calls are counted per minute instead. The split, all configurable:
  - `MARKET_DATA_DAILY_LIMIT` (default 25): what the provider allows a day.
  - `MARKET_DATA_TRADING_RESERVE` (default 15): calls the alert check never uses. It may only call while today's total, users included, is below 25 - 15 = 10 (`skippedReason: "trading_reserve"`).
  - `ALERT_DAILY_QUOTE_BUDGET` (default 10): the alert check's own cap (`"daily_quote_budget_used"`).
- Pacing: what is left of the budget is spread evenly over the rest of the session, so most 15-minute calls return `skippedReason: "pacing"` (with `nextFetchAfter`) without requesting a quote. With the defaults and one active symbol about 10 runs a day fetch (every 45 minutes); with three or more symbols, about 5 runs fetch 2 symbols each (every 90 minutes). Symbols rotate least recently checked first (`ALERT_MAX_SYMBOLS_PER_RUN`, default 2).
- With a paid data plan, raise `MARKET_DATA_DAILY_LIMIT`, `ALERT_DAILY_QUOTE_BUDGET` and `ALERT_MAX_SYMBOLS_PER_RUN` so every symbol is checked on every run.
- The response is a JSON summary: `ran`, `skippedReason`, `quoteProvider`, `mode`, `market`, `symbolsChecked`, `skippedSymbols`, `failedSymbols`, alert counts, `quotes` and `nextFetchAfter`. `quotes` holds only what applies to the mode: in `every_run` mode `finnhubUsedThisMinute`, `finnhubPerMinuteLimit` and `alphaVantageUsedToday`; in `paced` mode `alertUsedToday`, `alertBudget`, `alphaVantageUsedToday`, `providerDailyLimit` and `tradingReserve`. It never includes alert owners or other user data.
- Demo prices never trigger an alert.
- The in-app notification is the record of delivery; the email is best-effort. If creating the notification fails it is retried, up to `ALERT_MAX_NOTIFY_ATTEMPTS` (default 3) times within 24 hours.

## Trading integrity

- **Server-side pricing.** `POST /portfolio/buy` and `/sell` fill at the current market price fetched by the server. A `price` in the request body is ignored.
- **No double-spend.** Cash and holdings change through single conditional atomic updates (`cash_balance >= cost`, `shares >= n`), so concurrent orders cannot overspend or oversell. On a replica set (e.g. Atlas) the steps also run in one transaction; on a standalone MongoDB a failed order is rolled back step by step.
- **Admin approvals are exactly-once.** Approving or rejecting a manual deposit/withdrawal first claims the `pending` request with one conditional update, so simultaneous reviewers cannot apply the money twice, and the balance is changed with an atomic increment rather than saving a stale copy. A withdrawal is only approved while the balance still covers it.
- **Idempotent retries.** Send an `x-idempotency-key` header (or `reference_id`). A repeated key returns the original result with `duplicate: true`. A unique `(userId, reference_id)` index enforces this even for simultaneous requests.

## Test

- `npm test` runs the full Jest suite.
- The trade integration tests (`test/trade.*.integration.test.js`) run against a real in-memory MongoDB via `mongodb-memory-server`. The first run downloads a mongod binary (several hundred MB, cached afterwards).
- `npm run test:alerts` runs the analytics and alert tests.
- `npm run test:market` runs the market endpoint tests.
- `npm run test:portfolio` runs the portfolio tests.
- `npm run test:watch` runs Jest in watch mode.

## Helper Scripts

- `npm run test:auth-flow` exercises register, login, and `GET /me` against a running server.
- `npm run check:portfolio -- <userId>` looks up a portfolio by user id.
- `npm run docs:openapi` prints the bundled OpenAPI document.

`test-auth.js` accepts these optional environment variables:

- `API_BASE_URL`
- `TEST_AUTH_NAME`
- `TEST_AUTH_USERNAME`
- `TEST_AUTH_EMAIL`
- `TEST_AUTH_PASSWORD`

`check_portfolio.js` accepts a user id either as the first CLI argument or via `CHECK_PORTFOLIO_USER_ID`.

---

## API Overview

### Auth
- `POST /api/v1/register`
- `POST /api/v1/login`
- `GET /api/v1/me`
- `POST /api/v1/send-verification`
- `POST /api/v1/verify-email`
- `POST /api/v1/refresh-token`
- `POST /api/v1/logout`
- `POST /api/v1/logout-all`
- `GET /api/v1/sessions`
- `DELETE /api/v1/sessions/:id`

### Portfolio + Analytics
- `GET /api/v1/portfolio` (holdings valued at live prices, exactly as the dashboard and analytics value them: each holding has `live_price`, `market_value`, `unrealized_pnl`, `unrealized_pnl_percent` and `price_source` (`"market"`, or `"average_cost"` when its quote failed); `summary` has the figures below)
- `POST /api/v1/portfolio/buy`
- `POST /api/v1/portfolio/sell`
- `POST /api/v1/deposits/manual` (creates a pending manual deposit request)
- `POST /api/v1/withdrawals/manual` (creates a pending manual withdrawal request)
- `GET /api/v1/portfolio/dashboard`
- `GET /api/v1/portfolio/analytics`
- `GET /api/v1/portfolio/performance-history`
- `POST /api/v1/portfolio/reconcile`
- `GET /api/v1/portfolio/transactions`
- `GET /api/v1/portfolio/transactions/export?format=csv`

Portfolio figures (`GET /portfolio` `summary`, the dashboard `summary` and the top level of `GET /portfolio/analytics` carry the same values):

| Field | Meaning |
|---|---|
| `total_value` | cash + `market_value` |
| `market_value`, `invested` | holdings at live prices, and their cost |
| `unrealized_pnl` (`_percent`) | `market_value` - `invested`, on cost |
| `net_deposits` | approved deposits - approved withdrawals, summed from the transaction records (pending and rejected requests excluded) |
| `total_return` (`_percent`) | `total_value` - `net_deposits`, on net deposits (0 % when net deposits are 0 or less). Includes gains already taken from sales; adding or withdrawing cash never changes it |
| `unpriced_holdings` | holdings valued at average cost because their quote failed |

There is no combined `profit_loss`. The stored `total_value`, `profit_loss`, `profit_loss_percent`, `performance.unrealized_pnl`, `performance.total_return_pct` (portfolio) and `market_value` (holding) were never kept up to date and are no longer returned; `node scripts/unset-retired-valuation-fields.js` (dry run) or `--apply` deletes them from stored documents. Performance-history points carry `net_deposits` and `total_return` as of their date.

`summary` also has `change_since_last_close` (`_percent`): shares x (price - previous close) over holdings whose previous close is known (Finnhub `pc`, or price - change from Alpha Vantage), `null` when none is. Shares bought since the last close count from that close.

Range returns (dashboard `performance.ranges` for `1W`, `1M`, `3M`, `1Y`, `ALL`, and `returns_summary` / `benchmark_comparison` day, week and month) are time-weighted ([services/performance.service.js](services/performance.service.js)): one point per day from the portfolio snapshots plus today's live value, each day's return with that day's deposits and withdrawals taken out (Modified Dietz, flows mid-period), chained into an index. A deposit therefore never shows as a gain. `performance.series` is that index and `performance.benchmark.series` the SPY closes; the client rebases both to the selected range. Each range has `from` (its real start: later than asked when the account is younger) and `benchmark_from`. SPY history is Alpha Vantage's compact daily series (about 100 trading days), so for longer ranges the benchmark starts at its first available close; `performance.benchmark.stale` is `true` when it is a cached copy served because Alpha Vantage failed. The demo account's seeded history uses real prices: see [Demo mode](#demo-mode).

The dashboard payload also has `holdings` (valued live, largest first, with `weight_percent`), `recent_transactions` (latest 3) and `funding.pending_deposits`.

### Market
- `GET /api/v1/market/quote/:symbol`
- `GET /api/v1/market/search?q=` (US-listed common stock and ETFs only, since Finnhub's free plan prices only US listings; `404` when nothing matches)
- `GET /api/v1/market/history/:symbol`

### Alerts + Notifications
- `POST /api/v1/portfolio/alerts`
- `GET /api/v1/portfolio/alerts`
- `DELETE /api/v1/portfolio/alerts/:id`
- `GET /api/v1/notifications`
- `PATCH /api/v1/notifications/:id/read`
- `PATCH /api/v1/notifications/read-all`

### Admin + Docs
- `GET /api/v1/admin/overview`
- `GET /api/v1/admin/security-status`
- `GET /api/v1/admin/deposits`
- `POST /api/v1/admin/deposits/:id/approve`
- `POST /api/v1/admin/deposits/:id/reject`
- `GET /api/v1/admin/withdrawals`
- `POST /api/v1/admin/withdrawals/:id/approve`
- `POST /api/v1/admin/withdrawals/:id/reject`
- `GET /api/v1/docs/openapi.json`

> Admin routes require a JWT with `role: admin`.

## Transaction Reporting Filters

`GET /api/v1/portfolio/transactions` supports:

- `page`
- `limit`
- `type`
- `symbol`
- `startDate`
- `endDate`

Example:

```bash
GET /api/v1/portfolio/transactions?type=buy&symbol=AAPL&startDate=2026-04-01&endDate=2026-04-09&page=1&limit=20
```

## OpenAPI document

A lightweight spec is available at:

- `GET /api/v1/docs/openapi.json`

This can be used later by the frontend or external tools as a stable API contract.