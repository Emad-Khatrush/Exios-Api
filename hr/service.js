// HR (owner 2026-12-19): settings, work plans, holidays, check in / out, requests, and the admin's
// decisions. Every amount is a whole number and only becomes money once the admin approves: then it
// is written in the employee's accounting file (AccountingEmployeeAdjustment) — a deduction on the
// month of the day, overtime as a commission marked `source: 'overtime'` — so payroll picks it up.
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const ErrorHandler = require('../utils/errorHandler');
const User = require('../models/user');
const calc = require('./calc');
const { WorkPlan, AttendanceDay, HrRequest, HrSuggestion, Holiday } = require('./models');

const TZ = calc.TZ;
const DAY = 'YYYY-MM-DD';
const bad = (message) => new ErrorHandler(400, message);
const notFound = (message = 'غير موجود') => new ErrorHandler(404, message);
const dayOf = (date = new Date()) => moment(date).tz(TZ).format(DAY);
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && moment.tz(v, DAY, true, TZ).isValid();
const isHm = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const text = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const fullName = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ');
const STAFF = { isCanceled: { $ne: true }, $or: [{ 'roles.isEmployee': true }, { 'roles.isAdmin': true }, { 'roles.isAccountant': true }] };
const PLAN_TYPES = ['office', 'part_time', 'flexible', 'remote', 'none'];
const REQUEST_KINDS = ['permission', 'overtime', 'annual', 'sick'];
const KIND_TEXT = { late: 'تأخير', early: 'خروج مبكر', absence: 'غياب', short: 'نقص ساعات', manual: 'خصم' };

// ---- Settings -------------------------------------------------------------------------------------

const WEEK = Object.fromEntries([0, 1, 2, 3, 4, 6].map((d) => [d, { start: '09:00', end: '17:00' }]));
const DEFAULTS = {
  // The attendance switch (owner 2026-12-19): off until everything is set up. Off = no check in,
  // no requests, nothing for the employees, no nightly suggestions. Logins and activity are logged anyway.
  enabled: false,
  enabledFrom: null,
  offices: { tripoli: { label: 'طرابلس', days: WEEK, lat: null, lng: null, radius: 150 }, benghazi: { label: 'بنغازي', days: WEEK, lat: null, lng: null, radius: 150 } },
  graceMinutes: 15,
  // Overtime: a fixed amount an hour, in its own currency (paid as a commission, any currency is fine)
  overtimeHourly: 10,
  overtimeCurrency: 'LYD',
  reminderMinutes: 10,
  leave: { enabled: false, annualDays: 30, sickDays: 15 },
};
const settingsColl = () => mongoose.connection.db.collection('hrsettings');

async function getSettings() {
  const saved = (await settingsColl().findOne({ _id: 'main' }))?.settings || {};
  return { ...DEFAULTS, ...saved, offices: { ...DEFAULTS.offices, ...(saved.offices || {}) }, leave: { ...DEFAULTS.leave, ...(saved.leave || {}) } };
}

const cleanDays = (days) => {
  const out = {};
  for (const [wd, h] of Object.entries(days || {})) {
    if (!/^[0-6]$/.test(wd) || !h) continue;
    if (!isHm(h.start) || !isHm(h.end) || h.end <= h.start) throw bad('اكتب ساعات الدوام بشكل صحيح (من قبل إلى)');
    out[wd] = { start: h.start, end: h.end };
  }
  return out;
};
const num = (v, min, max, message) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(message);
  return n;
};

async function putSettings(body = {}, user) {
  const current = await getSettings();
  const next = { ...current };
  if (body.offices) {
    next.offices = {};
    for (const [code, o] of Object.entries(body.offices)) {
      if (!/^[a-z0-9_-]{2,30}$/.test(code)) continue;
      const lat = o.lat === null || o.lat === '' || o.lat === undefined ? null : num(o.lat, -90, 90, 'خط العرض غير صالح');
      const lng = o.lng === null || o.lng === '' || o.lng === undefined ? null : num(o.lng, -180, 180, 'خط الطول غير صالح');
      next.offices[code] = { label: text(o.label, 60) || code, days: cleanDays(o.days), lat, lng, radius: num(o.radius ?? 150, 20, 5000, 'مسافة المكتب بين 20 و5000 متر') };
    }
  }
  if (body.enabled != null) {
    next.enabled = !!body.enabled;
    // Counted from the day it is turned on: the days before had nobody checking in
    if (next.enabled && !current.enabled) next.enabledFrom = dayOf();
  }
  if (body.enabledFrom != null) {
    if (!isDay(body.enabledFrom)) throw bad('يوم بداية النظام غير صالح');
    next.enabledFrom = body.enabledFrom;
  }
  if (body.graceMinutes != null) next.graceMinutes = num(body.graceMinutes, 0, 120, 'السماح بين 0 و120 دقيقة');
  if (body.overtimeHourly != null) next.overtimeHourly = num(body.overtimeHourly, 0, 100000, 'سعر ساعة الإضافي غير صالح');
  if (body.reminderMinutes != null) next.reminderMinutes = num(body.reminderMinutes, 0, 120, 'التذكير بين 0 و120 دقيقة');
  if (body.leave) {
    next.leave = {
      enabled: !!body.leave.enabled,
      annualDays: num(body.leave.annualDays ?? current.leave.annualDays, 0, 365, 'أيام الإجازة السنوية غير صالحة'),
      sickDays: num(body.leave.sickDays ?? current.leave.sickDays, 0, 365, 'أيام الإجازة المرضية غير صالحة'),
    };
  }
  await settingsColl().updateOne({ _id: 'main' }, { $set: { settings: next, updatedAt: new Date(), updatedBy: user?._id || null } }, { upsert: true });
  return getSettings();
}

// ---- Plans and holidays ---------------------------------------------------------------------------

const plainPlan = (p) => (p ? { ...p, days: p.days instanceof Map ? Object.fromEntries(p.days) : p.days } : null);

async function plansOf(userId) {
  return (await WorkPlan.find({ user: userId }).sort({ from: 1 }).lean()).map(plainPlan);
}

async function savePlan(userId, body = {}, by) {
  if (!mongoose.isValidObjectId(userId) || !(await User.exists({ _id: userId, ...STAFF }))) throw notFound('الموظف غير موجود');
  if (!PLAN_TYPES.includes(body.type)) throw bad('اختر نظام الدوام');
  if (!isDay(body.from)) throw bad('اختر من أي يوم يبدأ هذا النظام');
  const days = cleanDays(body.days);
  if (body.type === 'part_time' && !Object.keys(days).length) throw bad('حدد أيام وساعات الدوام الجزئي');
  const plan = {
    user: userId, from: body.from, type: body.type, office: text(body.office, 30) || undefined,
    days: Object.keys(days).length ? days : undefined,
    dailyHours: body.type === 'flexible' ? num(body.dailyHours ?? 8, 1, 16, 'ساعات اليوم بين 1 و16') : undefined,
    checkLocation: body.checkLocation !== false, suggestDeductions: body.type === 'remote' ? body.suggestDeductions === true : body.suggestDeductions !== false,
    remind: body.remind !== false, widget: body.type === 'none' ? false : body.widget !== false, note: text(body.note), by: by?._id,
  };
  // One plan per start day: saving the same day again replaces it
  await WorkPlan.findOneAndUpdate({ user: userId, from: body.from }, { $set: plan }, { upsert: true, new: true });
  return plansOf(userId);
}

async function deletePlan(userId, planId) {
  await WorkPlan.deleteOne({ _id: planId, user: userId });
  return plansOf(userId);
}

const holidaySet = async (fromDay, toDay) => new Set((await Holiday.find({ day: { $gte: fromDay, $lte: toDay } }).lean()).map((h) => h.day));

// Approved leave days of a person between two days
async function leaveSet(userId, fromDay, toDay) {
  const rows = await HrRequest.find({ user: userId, kind: { $in: ['annual', 'sick'] }, status: 'approved', day: { $lte: toDay }, to: { $gte: fromDay } }).lean();
  const set = new Set();
  for (const r of rows) for (let d = moment.tz(r.day, DAY, TZ); d.format(DAY) <= r.to; d.add(1, 'day')) set.add(d.format(DAY));
  return set;
}

// Everything that decides a person's day
async function contextFor(user, day) {
  const settings = await getSettings();
  const plan = calc.planFor(await plansOf(user._id), day);
  const officeCode = plan?.office || user.office || 'tripoli';
  const office = settings.offices[officeCode] || null;
  const [holidays, leaveDays] = await Promise.all([holidaySet(day, day), leaveSet(user._id, day, day)]);
  const rule = calc.dayRule({ day, plan, office, holidays, leaveDays });
  return { settings, plan, office, officeCode, rule, holidays, leaveDays };
}

// ---- Check in / out -------------------------------------------------------------------------------

const lastOpen = (doc) => (doc?.punches || []).slice().reverse().find((p) => p.in && !p.out);

const PLACE_ERRORS = ['denied', 'unavailable', 'timeout', 'insecure', 'unsupported'];
// On for this day: switched on, and the day is not before it was
const isOn = (settings, day) => !!settings.enabled && (!settings.enabledFrom || day >= settings.enabledFrom);
const OFF_MESSAGE = 'نظام الحضور غير مفعّل بعد';

async function punch(user, { action, place } = {}, { now = new Date() } = {}) {
  if (!['in', 'out'].includes(action)) throw bad('اختر وصلت أو خرجت');
  if (!(await getSettings()).enabled) throw bad(OFF_MESSAGE);
  const day = dayOf(now);
  const { office, rule } = await contextFor(user, day);
  let checked = rule.checkLocation === false ? { ...(calc.placeCheck(place, null)), inside: null } : calc.placeCheck(place, office);
  // No place from the browser: keep why, so the admin knows (refused permission, no location service…)
  if (checked.lat == null && place && place.error) checked = { ...checked, error: PLACE_ERRORS.includes(place.error) ? place.error : 'unknown' };
  const doc = await AttendanceDay.findOneAndUpdate({ user: user._id, day }, { $setOnInsert: { user: user._id, day, punches: [] } }, { upsert: true, new: true });
  const open = lastOpen(doc);
  if (action === 'in') {
    if (open) throw bad('سجّلت وصولك من قبل، سجّل خروجك أولاً');
    doc.punches.push({ in: now, inPlace: checked });
  } else {
    if (!open) throw bad('لم تسجّل وصولك اليوم');
    open.out = now;
    open.outPlace = checked;
  }
  await doc.save();
  return { day, punches: doc.punches, place: checked };
}

// ---- Requests -------------------------------------------------------------------------------------

async function createRequest(user, body = {}, { attachment } = {}) {
  if (!(await getSettings()).enabled) throw bad(OFF_MESSAGE);
  const kind = body.kind;
  if (!REQUEST_KINDS.includes(kind)) throw bad('اختر نوع الطلب');
  if (!isDay(body.day)) throw bad('اختر اليوم');
  const reason = text(body.reason, 1000);
  const row = { user: user._id, kind, day: body.day, reason };
  if (kind === 'permission' || kind === 'overtime') {
    if (!isHm(body.from) || !isHm(body.until) || body.until <= body.from) throw bad('اختر من ساعة إلى ساعة');
    if (!reason) throw bad('اكتب السبب');
    Object.assign(row, { from: body.from, until: body.until, minutes: calc.toMinutes(body.until) - calc.toMinutes(body.from) });
  } else {
    const settings = await getSettings();
    if (!settings.leave.enabled) throw bad('الإجازات غير مفعّلة');
    const to = body.to || body.day;
    if (!isDay(to) || to < body.day) throw bad('اختر من يوم إلى يوم');
    Object.assign(row, { to, attachment: attachment || undefined });
  }
  return HrRequest.create(row);
}

async function cancelOwnRequest(user, id) {
  const r = await HrRequest.findOneAndUpdate({ _id: id, user: user._id, status: 'pending' }, { $set: { status: 'canceled' } }, { new: true });
  if (!r) throw notFound('الطلب غير موجود أو تم البتّ فيه');
  return r;
}

// Leave taken this year per kind (approved days), against the yearly allowance
async function leaveBalance(userId, settings, year = dayOf().slice(0, 4)) {
  const rows = await HrRequest.find({ user: userId, kind: { $in: ['annual', 'sick'] }, status: 'approved', day: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } }).lean();
  const used = { annual: 0, sick: 0 };
  for (const r of rows) used[r.kind] += moment.tz(r.to, DAY, TZ).diff(moment.tz(r.day, DAY, TZ), 'days') + 1;
  return { annual: { allowed: settings.leave.annualDays, used: used.annual, left: settings.leave.annualDays - used.annual }, sick: { allowed: settings.leave.sickDays, used: used.sick, left: settings.leave.sickDays - used.sick } };
}

// ---- Money (through accounting) -------------------------------------------------------------------

const employees = () => require('../accounting/services/employees');
const { runInTransaction } = require('../accounting/services/transaction');
const { Adjustment } = require('../accounting/models/Employee');

// The person's salary and its rates for the month of a day
async function ratesFor(user, day, ctx) {
  const person = await employees().get(String(user._id)).catch(() => null);
  const salary = Number(person?.baseSalary) || 0;
  const month = day.slice(0, 7);
  const holidays = await holidaySet(`${month}-01`, `${month}-31`);
  const days = calc.workDays({ month, plan: ctx.plan, office: ctx.office, holidays });
  const dayMinutes = ctx.rule.minutes || (ctx.plan?.dailyHours ? ctx.plan.dailyHours * 60 : 480);
  return { person, salary, workDays: days, currency: person?.salaryCurrency || 'USD', rates: calc.rates({ salary, workDays: days, dayMinutes }) };
}

// How an amount is worked out, shown beside every amount the admin decides (owner 2026-12-19:
// "clear what goes to the account and on what it was calculated")
async function explain(userId, day) {
  const user = await User.findById(userId).lean();
  if (!user) return null;
  const ctx = await contextFor(user, day);
  const { salary, workDays, currency, rates } = await ratesFor(user, day, ctx);
  const settings = await getSettings();
  const r2 = (n) => Math.round(n * 100) / 100;
  return { salary, currency, workDays, dayMinutes: rates.dayMinutes, day: r2(rates.day), hour: r2(rates.minute * 60), minute: Math.round(rates.minute * 10000) / 10000, overtimeHourly: settings.overtimeHourly, overtimeCurrency: settings.overtimeCurrency };
}

// Writes a movement in the accounting file of the person; returns its id
async function addMoney(userId, { kind, day, amount, currency, reason, source }, req) {
  return runInTransaction(async (session) => {
    const doc = await employees().addAdjustment(String(userId), { kind, day, month: day.slice(0, 7), amount, currency, reason }, { session, req });
    if (source) await Adjustment.updateOne({ _id: doc._id }, { $set: { source } }, { session });
    return doc._id;
  });
}
const removeMoney = (userId, adjustmentId, req) => runInTransaction((session) => employees().cancelAdjustment(String(userId), adjustmentId, { session, req }));

// The admin decides a request. Overtime: the hours approved (minutes, default as asked) make the amount
async function decideRequest(id, { approve, minutes, amount: given, note } = {}, req) {
  const r = await HrRequest.findOne({ _id: id, status: 'pending' });
  if (!r) throw notFound('الطلب غير موجود أو تم البتّ فيه');
  r.status = approve ? 'approved' : 'rejected';
  r.decidedBy = req.user._id;
  r.decidedAt = new Date();
  r.note = text(note, 1000);
  if (approve && r.kind === 'overtime') {
    const user = await User.findById(r.user).lean();
    const ctx = await contextFor(user, r.day);
    const { rates, currency } = await ratesFor(user, r.day, ctx);
    const settings = await getSettings();
    const approved = minutes != null ? Math.round(num(minutes, 1, 24 * 60, 'الدقائق غير صالحة')) : r.minutes;
    // The admin may write another amount (more or less), whole numbers only
    const amount = given != null && given !== '' ? wholeAmount(given) : calc.overtimeAmount({ minutes: approved, hourly: settings.overtimeHourly });
    if (amount < 1) throw bad('مبلغ الإضافي أقل من 1: حدّد سعر ساعة الإضافي في الإعدادات أو اكتب المبلغ');
    r.minutes = approved;
    r.amount = amount;
    r.adjustmentId = await addMoney(r.user, { kind: 'commission', day: r.day, amount, currency: settings.overtimeCurrency || 'LYD', reason: `إضافي يوم ${r.day} (${Math.round(approved / 6) / 10} ساعة)${r.reason ? `: ${r.reason}` : ''}`, source: 'overtime' }, req);
  }
  await r.save();
  // A permission or leave approved after the night: calculate those days again, so the late /
  // absence suggestions they excuse go (deductions already approved stay for the admin to decide)
  if (approve && r.kind !== 'overtime') {
    const today = dayOf();
    const nightly = require('./nightly');
    for (let d = moment.tz(r.day, DAY, TZ); d.format(DAY) <= (r.to || r.day) && d.format(DAY) < today; d.add(1, 'day')) {
      await nightly.runFor(d.format(DAY), { userIds: [r.user] });
    }
  }
  return r;
}

const reasonOf = (s) => `${KIND_TEXT[s.kind] || 'خصم'} يوم ${s.day}${s.minutes && s.kind !== 'absence' ? ` (${s.minutes} دقيقة)` : ''}${s.note ? `: ${s.note}` : ''}`;
const wholeAmount = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw bad('المبلغ رقم صحيح أكبر من صفر');
  return n;
};

// approve | edit (amount) | cancel. After approval, edit and cancel go through accounting (refused there
// once the month's salary is paid); every change stays in the history.
async function decideSuggestion(id, { action, amount, note } = {}, req) {
  const s = await HrSuggestion.findById(id);
  if (!s || s.status === 'canceled') throw notFound('الخصم غير موجود');
  const before = { status: s.status, amount: s.amount };
  const why = text(note, 1000);
  if (action === 'approve') {
    if (s.status !== 'suggested') throw bad('الخصم معتمد من قبل');
    if (amount != null) s.amount = wholeAmount(amount);
    s.adjustmentId = await addMoney(s.user, { kind: 'deduction', day: s.day, amount: s.amount, currency: s.currency, reason: reasonOf({ ...s.toObject(), note: why }), source: 'attendance' }, req);
    s.status = 'approved';
  } else if (action === 'edit') {
    const next = wholeAmount(amount);
    if (s.status === 'approved') {
      await removeMoney(s.user, s.adjustmentId, req);
      s.adjustmentId = await addMoney(s.user, { kind: 'deduction', day: s.day, amount: next, currency: s.currency, reason: reasonOf({ ...s.toObject(), note: why }), source: 'attendance' }, req);
    }
    s.amount = next;
  } else if (action === 'cancel') {
    if (!why) throw bad('اكتب سبب الإلغاء');
    if (s.status === 'approved' && s.adjustmentId) await removeMoney(s.user, s.adjustmentId, req);
    s.status = 'canceled';
  } else throw bad('إجراء غير معروف');
  s.history.push({ at: new Date(), by: req.user._id, action, before, after: { status: s.status, amount: s.amount }, note: why });
  await s.save();
  return s;
}

// A deduction or overtime the admin enters by hand (approved at once)
async function addManual(userId, body = {}, req) {
  if (!mongoose.isValidObjectId(userId)) throw notFound('الموظف غير موجود');
  const user = await User.findOne({ _id: userId, ...STAFF }).lean();
  if (!user) throw notFound('الموظف غير موجود');
  if (!isDay(body.day)) throw bad('اختر اليوم');
  const reason = text(body.reason, 1000);
  if (!reason) throw bad('اكتب السبب');
  const ctx = await contextFor(user, body.day);
  const { rates, currency } = await ratesFor(user, body.day, ctx);
  if (body.kind === 'overtime') {
    const minutes = Math.round(num(body.minutes, 1, 24 * 60, 'اكتب ساعات الإضافي'));
    const settings = await getSettings();
    const amount = body.amount != null && body.amount !== '' ? wholeAmount(body.amount) : calc.overtimeAmount({ minutes, hourly: settings.overtimeHourly });
    if (amount < 1) throw bad('مبلغ الإضافي أقل من 1: حدّد سعر ساعة الإضافي في الإعدادات أو اكتب المبلغ');
    const adjustmentId = await addMoney(userId, { kind: 'commission', day: body.day, amount, currency: settings.overtimeCurrency || 'LYD', reason: `إضافي يوم ${body.day}: ${reason}`, source: 'overtime' }, req);
    return HrRequest.create({ user: userId, kind: 'overtime', day: body.day, reason, minutes, amount, adjustmentId, status: 'approved', decidedBy: req.user._id, decidedAt: new Date(), note: 'أدخله المدير' });
  }
  const amount = wholeAmount(body.amount);
  const s = new HrSuggestion({ user: userId, day: body.day, kind: `manual-${Date.now()}`, amount, currency, status: 'approved', history: [] });
  s.adjustmentId = await addMoney(userId, { kind: 'deduction', day: body.day, amount, currency, reason: `خصم يوم ${body.day}: ${reason}`, source: 'manual' }, req);
  s.history.push({ at: new Date(), by: req.user._id, action: 'manual', after: { status: 'approved', amount }, note: reason });
  return s.save();
}

// The admin corrects a day's punches (forgotten check-out, a mistake); the reason stays in the day
async function fixDay(userId, day, { punches, note } = {}, req) {
  if (!isDay(day)) throw bad('اليوم غير صالح');
  const why = text(note, 500);
  if (!why) throw bad('اكتب سبب التصحيح');
  const rows = (Array.isArray(punches) ? punches : []).map((p) => {
    if (!isHm(p.in) || (p.out && (!isHm(p.out) || p.out <= p.in))) throw bad('اكتب أوقات الدخول والخروج بشكل صحيح');
    const toDate = (hm) => moment.tz(`${day} ${hm}`, 'YYYY-MM-DD HH:mm', TZ).toDate();
    return { in: toDate(p.in), out: p.out ? toDate(p.out) : undefined, by: req.user._id };
  });
  const doc = await AttendanceDay.findOneAndUpdate({ user: userId, day }, { $setOnInsert: { user: userId, day } }, { upsert: true, new: true });
  doc.history.push({ at: new Date(), by: req.user._id, action: 'fix', before: doc.punches.map((p) => ({ in: p.in, out: p.out })), after: rows.map((p) => ({ in: p.in, out: p.out })), note: why });
  doc.punches = rows;
  await doc.save();
  // A day already calculated is calculated again (suggestions not decided yet are replaced)
  await require('./nightly').runFor(day, { userIds: [userId] });
  return doc;
}

module.exports = {
  isOn,
  DEFAULTS, PLAN_TYPES, KIND_TEXT, STAFF, dayOf, isDay, fullName, getSettings, putSettings, plansOf, savePlan, deletePlan, holidaySet, leaveSet, contextFor,
  punch, createRequest, cancelOwnRequest, leaveBalance, ratesFor, explain, decideRequest, decideSuggestion, addManual, fixDay,
};
