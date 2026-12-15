// Customer follow-up calls (owner 2026-12-15): the tasks, the manual campaigns, the customers who asked
// not to be called, and the daily runs.
const mongoose = require('mongoose');
const { Schema } = mongoose;

const callSchema = new Schema({
  at: { type: Date, required: true },
  by: { type: Schema.Types.ObjectId, ref: 'User' },
  outcome: { type: String, required: true },
  complaint: String,
  note: String,
}, { _id: false });

const taskSchema = new Schema({
  // auto:<reason>:<customer>:<day> or campaign:<campaign>:<customer>: a rerun never makes it twice
  key: { type: String, required: true, unique: true },
  customer: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  customerName: String,
  customerCode: String,
  phone: String,
  office: String,
  reason: { type: String, required: true },
  campaign: { type: Schema.Types.ObjectId, ref: 'FollowupCampaign', index: true },
  why: String,
  facts: [String],
  goal: String,
  points: [String],
  // In the comparison group: nobody calls, only the result is measured
  holdout: { type: Boolean, default: false },
  assignee: { type: Schema.Types.ObjectId, ref: 'User', index: true },
  // open, done, holdout
  status: { type: String, required: true, index: true },
  dueAt: Date,
  // Postponed: not shown as «to do» before this day
  startAt: Date,
  doneAt: Date,
  lastContactAt: Date,
  calls: [callSchema],
}, { timestamps: true });
taskSchema.index({ status: 1, assignee: 1, dueAt: 1 });

const campaignSchema = new Schema({
  title: { type: String, required: true },
  goal: String,
  points: [String],
  // The analyses list it came from (its name)
  source: String,
  dueDays: Number,
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

const blockSchema = new Schema({
  customer: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  by: { type: Schema.Types.ObjectId, ref: 'User' },
  note: String,
}, { timestamps: true });

const runSchema = new Schema({
  day: String,
  dryRun: { type: Boolean, default: false },
  status: String, // running, done, failed
  startedAt: Date,
  finishedAt: Date,
  created: Schema.Types.Mixed,
  holdout: Number,
  skipped: Schema.Types.Mixed,
  unassigned: Number,
  reassigned: Number,
  error: String,
  by: { type: Schema.Types.ObjectId, ref: 'User' },
});

const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

module.exports = {
  FollowupTask: model('FollowupTask', taskSchema),
  FollowupCampaign: model('FollowupCampaign', campaignSchema),
  FollowupBlock: model('FollowupBlock', blockSchema),
  FollowupRun: model('FollowupRun', runSchema),
};
