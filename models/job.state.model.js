const mongoose = require('mongoose');

// Small shared state for scheduled jobs, one document per job (_id = job name).
//  * lastStartedAt: when a run last claimed the job, so overlapping schedulers
//    (cron-job.org, GitHub Actions, Vercel Cron) do not repeat the same work.
//  * quotaDay / quotesUsed: market-data calls this job made on that UTC day, so the
//    job stays inside its share of the provider's daily quota.
const jobStateSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  lastStartedAt: { type: Date, default: null },
  quotaDay: { type: String, default: '' },
  quotesUsed: { type: Number, default: 0, min: 0 },
}, { timestamps: true, strict: 'throw', versionKey: false });

const JobStateModel = mongoose.models.JobState || mongoose.model('JobState', jobStateSchema);

module.exports = JobStateModel;
