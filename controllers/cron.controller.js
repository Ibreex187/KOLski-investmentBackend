const { runScheduledAlertCheck } = require('../services/alert.schedule');
const { resetDemoAccount } = require('../services/demo.service');
const { success, error } = require('../utils/response');

// GET|POST /api/v1/internal/cron/check-alerts
// Runs one scheduled alert check. Returns a summary (counts, ticker symbols and why a run
// was skipped), never alert owners or user data. Outside US market hours, or right after
// another run, it returns without calling the market-data provider.
async function checkAlerts(req, res) {
  try {
    const summary = await runScheduledAlertCheck();
    return success(res, summary);
  } catch (err) {
    console.error('Cron alert check failed:', err);
    return error(res, 'Alert check failed', 500);
  }
}

// GET|POST /api/v1/internal/cron/reset-demo
// Wipes and reseeds the shared public demo account. Returns ids only.
async function resetDemo(req, res) {
  try {
    const result = await resetDemoAccount();
    return success(res, result);
  } catch (err) {
    console.error('Demo reset failed:', err);
    return error(res, 'Demo reset failed', 500);
  }
}

module.exports = { checkAlerts, resetDemo };
