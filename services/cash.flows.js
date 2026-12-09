const mongoose = require('mongoose');
const TransactionModel = require('../models/transaction.model');

// Money the user put in or took out, from the transaction records: approved (completed)
// deposits count +, approved withdrawals -. Pending requests have not moved money and
// rejected (failed) ones never will. Each flow is dated when the money moved: a manual
// transfer's approval time, else the record's creation time.
//
// Net deposits come from these records rather than the portfolio's stored
// total_deposited / total_withdrawn, so they can also be read as of any past date
// (needed for time-weighted returns).
async function loadCashFlows(userId) {
  if (mongoose.connection.readyState !== 1) return [];
  const records = await TransactionModel.find({
    userId,
    type: { $in: ['deposit', 'withdrawal'] },
    status: { $nin: ['pending', 'failed'] },
  }).select('type total createdAt metadata.approved_at').lean();

  return records
    .map((tx) => ({
      date: new Date(tx.metadata?.approved_at || tx.createdAt),
      amount: (tx.type === 'deposit' ? 1 : -1) * Number(tx.total || 0),
    }))
    .filter((flow) => Number.isFinite(flow.amount) && !Number.isNaN(flow.date.getTime()))
    .sort((a, b) => a.date - b.date);
}

// Net deposits as of `date` (all of them when no date is given).
function netDepositsAt(flows, date) {
  const cutoff = date ? new Date(date).getTime() : Infinity;
  return flows.reduce((sum, flow) => (flow.date.getTime() <= cutoff ? sum + flow.amount : sum), 0);
}

module.exports = { loadCashFlows, netDepositsAt };
