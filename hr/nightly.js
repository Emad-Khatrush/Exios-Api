// HR (owner 2026-12-19): every night the day that ended is read for each person with a work plan, and
// the deductions it calls for are SUGGESTED (late, early leave, absence, short of a quota) for the
// admin to approve, edit or cancel. A day still open (checked in, never out) suggests nothing until the
// admin fixes it. Running a day again replaces only what nobody decided yet.
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const User = require('../models/user');
const calc = require('./calc');
const { WorkPlan, AttendanceDay, HrRequest, HrSuggestion } = require('./models');

const TZ = calc.TZ;
const DAY = 'YYYY-MM-DD';
const runs = () => mongoose.connection.db.collection('hrruns');

// The suggestions of one person's day (pure apart from the reads in runFor)
function suggestFor({ rule, punches, permissions, graceMinutes, rates }) {
  if (!rule || rule.kind === 'off' || !rule.suggest) return { result: null, rows: [] };
  const result = calc.evaluateDay({ rule, punches, permissions, graceMinutes });
  if (result.open) return { result, rows: [] };
  return { result, rows: calc.suggestionsFor(result, rates) };
}

async function runFor(day, { userIds = null } = {}) {
  const service = require('./service');
  const filter = userIds ? { user: { $in: userIds.map((id) => new mongoose.Types.ObjectId(String(id))) } } : {};
  const withPlans = await WorkPlan.distinct('user', { ...filter, from: { $lte: day } });
  const users = await User.find({ _id: { $in: withPlans }, ...service.STAFF }).lean();
  const settings = await service.getSettings();
  let made = 0;
  for (const user of users) {
    const ctx = await service.contextFor(user, day);
    const [attendance, permissions] = await Promise.all([
      AttendanceDay.findOne({ user: user._id, day }).lean(),
      HrRequest.find({ user: user._id, day, kind: 'permission', status: 'approved' }).lean(),
    ]);
    const { rates, currency } = await service.ratesFor(user, day, ctx);
    const { rows } = suggestFor({ rule: ctx.rule, punches: attendance?.punches || [], permissions: permissions.map((p) => ({ from: p.from, to: p.until })), graceMinutes: settings.graceMinutes, rates });
    // What nobody decided yet is replaced; decided ones stay as they are
    await HrSuggestion.deleteMany({ user: user._id, day, status: 'suggested' });
    const decided = new Set((await HrSuggestion.find({ user: user._id, day }, { kind: 1 }).lean()).map((s) => s.kind));
    for (const row of rows) {
      if (decided.has(row.kind)) continue;
      await HrSuggestion.create({ user: user._id, day, ...row, currency, status: 'suggested', history: [] });
      made += 1;
    }
  }
  return { day, people: users.length, made };
}

// Yesterday (Libya time), once: checked every hour, so a server that was down at night catches up
async function tick(now = new Date()) {
  const day = moment(now).tz(TZ).subtract(1, 'day').format(DAY);
  const taken = await runs().findOneAndUpdate({ _id: day, status: { $ne: 'done' }, $or: [{ takenAt: { $exists: false } }, { takenAt: { $lt: new Date(now.getTime() - 30 * 60 * 1000) } }] },
    { $set: { takenAt: now, status: 'running' } }, { upsert: true, returnDocument: 'after' }).catch((error) => (error.code === 11000 ? null : Promise.reject(error)));
  const doc = taken?.value !== undefined ? taken.value : taken;
  if (!doc) return null;
  const service = require('./service');
  // Off, or a day before it was turned on: nothing to suggest (and never later: that day is done)
  const result = service.isOn(await service.getSettings(), day) ? await runFor(day) : { day, skipped: true };
  await runs().updateOne({ _id: day }, { $set: { status: 'done', finishedAt: new Date(), result } });
  return result;
}

let timer = null;
function startNightly() {
  if (timer) return;
  const run = () => tick().then((r) => { if (r && !r.skipped) console.log(`[hr] ${r.day}: ${r.made} suggestions for ${r.people} people`); }).catch((e) => console.error('[hr] nightly failed:', e.message));
  timer = setInterval(run, 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  setTimeout(run, 3 * 60 * 1000).unref?.();
}

module.exports = { runFor, tick, startNightly, suggestFor };
