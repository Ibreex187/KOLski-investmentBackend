const mongoose = require('mongoose');

// Small shared state for scheduled jobs, one document per job (_id = job name).
//  * lastStartedAt: when a run last claimed the job, so overlapping schedulers
//    (cron-job.org, GitHub Actions, Vercel Cron) do not repeat the same work.
//  * lastFetchAt: when a run last requested quotes (used to spread them over the day).
//  * quotaDay / quotesUsed: market-data calls made on that UTC day: by this job for a job
//    document, by everything for the 'market-data' document (utils/market.quota.js).
//  * windowKey / windowCount: calls in the current minute (the 'finnhub' document).
const jobStateSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  lastStartedAt: { type: Date, default: null },
  lastFetchAt: { type: Date, default: null },
  quotaDay: { type: String, default: '' },
  quotesUsed: { type: Number, default: 0, min: 0 },
  windowKey: { type: String, default: '' },
  windowCount: { type: Number, default: 0, min: 0 },
}, { timestamps: true, strict: 'throw', versionKey: false });

const JobStateModel = mongoose.models.JobState || mongoose.model('JobState', jobStateSchema);

module.exports = JobStateModel;
