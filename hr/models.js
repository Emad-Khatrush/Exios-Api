// HR (owner 2026-12-19): work plans, attendance, requests, suggested deductions, holidays, and the
// staff login and activity logs. The money itself lives in accounting (AccountingEmployeeAdjustment):
// an approved deduction or overtime becomes a movement there.
const mongoose = require('mongoose');
const { Schema } = mongoose;
const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
const YEAR_S = 366 * 24 * 3600;

const hoursSchema = new Schema({ start: String, end: String }, { _id: false });
// error: why the phone gave no place (denied / unavailable / timeout / insecure / unsupported / unknown)
const placeSchema = new Schema({ lat: Number, lng: Number, accuracy: Number, distance: Number, inside: Boolean, error: String }, { _id: false });
const historySchema = new Schema({ at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, action: String, before: Schema.Types.Mixed, after: Schema.Types.Mixed, note: String }, { _id: false });

// A person's way of working from a day on (a later plan replaces it from its own day)
const WorkPlan = model('HrWorkPlan', new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  from: { type: String, required: true },
  // office | part_time | flexible | remote | none
  type: { type: String, required: true },
  office: String,
  // weekday (0 Sunday … 6 Saturday) -> hours; empty: the office's hours
  days: { type: Map, of: hoursSchema, default: undefined },
  dailyHours: Number,
  checkLocation: { type: Boolean, default: true },
  suggestDeductions: { type: Boolean, default: true },
  remind: { type: Boolean, default: true },
  widget: { type: Boolean, default: true },
  note: String,
  by: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true }));

const AttendanceDay = model('HrAttendanceDay', new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  day: { type: String, required: true },
  punches: [new Schema({ in: Date, out: Date, inPlace: placeSchema, outPlace: placeSchema, by: { type: Schema.Types.ObjectId, ref: 'User' } }, { _id: true })],
  history: [historySchema],
  remindedIn: Date,
  remindedOut: Date,
}, { timestamps: true }).index({ user: 1, day: 1 }, { unique: true }).index({ day: 1 }));

// permission (hours of a day) | annual | sick (days) | overtime (hours of a day)
const HrRequest = model('HrRequest', new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  kind: { type: String, required: true },
  day: { type: String, required: true },
  to: String,
  from: String,
  until: String,
  reason: String,
  attachment: String,
  status: { type: String, default: 'pending', index: true },
  decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  decidedAt: Date,
  note: String,
  minutes: Number,
  amount: Number,
  adjustmentId: Schema.Types.ObjectId,
}, { timestamps: true }));

// A deduction the nightly run suggests; the admin approves (→ accounting), edits or cancels it
const HrSuggestion = model('HrSuggestion', new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  day: { type: String, required: true },
  // late | early | absence | short
  kind: { type: String, required: true },
  minutes: Number,
  amount: { type: Number, required: true },
  currency: String,
  status: { type: String, default: 'suggested', index: true },
  adjustmentId: Schema.Types.ObjectId,
  history: [historySchema],
}, { timestamps: true }).index({ user: 1, day: 1, kind: 1 }, { unique: true }));

const Holiday = model('HrHoliday', new Schema({ day: { type: String, required: true, unique: true }, name: String }, { timestamps: true }));

const LoginLog = model('HrLoginLog', new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
  username: String,
  at: { type: Date, default: Date.now },
  // login | logout
  event: { type: String, default: 'login' },
  ok: Boolean,
  reason: String,
  ip: String,
  userAgent: String,
}).index({ at: 1 }, { expireAfterSeconds: YEAR_S }));

const ActivityDay = model('HrActivityDay', new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  day: { type: String, required: true },
  first: Date,
  last: Date,
  minutes: { type: Number, default: 0 },
  expireAt: Date,
}).index({ user: 1, day: 1 }, { unique: true }).index({ expireAt: 1 }, { expireAfterSeconds: 0 }));

module.exports = { WorkPlan, AttendanceDay, HrRequest, HrSuggestion, Holiday, LoginLog, ActivityDay };
