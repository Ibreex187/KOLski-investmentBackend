// One-off clean-up: removes valuation fields that were stored but never kept up to date
// (portfolio total_value / profit_loss / profit_loss_percent / performance.unrealized_pnl /
// performance.total_return_pct, holding market_value, snapshot profit_loss). Responses
// already leave them out, so running this is optional. Safe to run more than once.
//
//   node scripts/unset-retired-valuation-fields.js          (dry run: counts only)
//   node scripts/unset-retired-valuation-fields.js --apply  (removes them)
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const { connectToDatabase } = require('../utils/db');
const PortfolioModel = require('../models/portfolio.model');
const HoldingModel = require('../models/holding.model');
const PortfolioSnapshotModel = require('../models/portfolio.snapshot.model');

const { RETIRED_FIELDS, RETIRED_PERFORMANCE_FIELDS } = PortfolioModel;
const portfolioPaths = [...RETIRED_FIELDS, ...RETIRED_PERFORMANCE_FIELDS.map((field) => `performance.${field}`)];

const targets = [
  { name: 'portfolios', collection: () => PortfolioModel.collection, paths: portfolioPaths },
  { name: 'holdings', collection: () => HoldingModel.collection, paths: ['market_value'] },
  { name: 'portfolio snapshots', collection: () => PortfolioSnapshotModel.collection, paths: ['profit_loss'] },
];

async function run(apply) {
  await connectToDatabase();
  const local = /^(localhost|127\.0\.0\.1)$/.test(mongoose.connection.host);
  console.log(`database: ${mongoose.connection.name} (${local ? 'local' : 'remote'})`);
  try {
    for (const target of targets) {
      const filter = { $or: target.paths.map((path) => ({ [path]: { $exists: true } })) };
      if (apply) {
        const unset = Object.fromEntries(target.paths.map((path) => [path, '']));
        const result = await target.collection().updateMany(filter, { $unset: unset });
        console.log(`${target.name}: removed from ${result.modifiedCount} documents`);
      } else {
        console.log(`${target.name}: ${await target.collection().countDocuments(filter)} documents to clean (dry run)`);
      }
    }
  } finally {
    await mongoose.disconnect();
  }
}

run(process.argv.includes('--apply')).catch((error) => {
  console.error('Clean-up failed:', error.message);
  process.exit(1);
});
