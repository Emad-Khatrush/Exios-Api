// HR (owner 2026-12-19): what the pages show. «حضوري» (every staff member, their own), «اليوم الآن» and
// «للمراجعة» for the HR admin, the employee card (salary, the month's commissions, overtime,
// deductions, loan, expected net, attendance), and the login and activity records.
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const User = require('../models/user');
const calc = require('./calc');
const service = require('./service');
const { AttendanceDay, HrRequest, HrSuggestion, LoginLog, ActivityDay } = require('./models');

const TZ = calc.TZ;
const DAY = 'YYYY-MM-DD';
const ACTIVE_MS = 5 * 60 * 1000;
const fullName = service.fullName;
const monthDays = (month) => {
  const first = moment.tz(`${month}-01`, DAY, TZ);
  const out = [];
  for (let d = first.clone(); d.month() === first.month(); d.add(1, 'day')) out.push(d.format(DAY));
  return out;
};
const validMonth = (m) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(m || '') ? m : moment().tz(TZ).format('YYYY-MM'));
const hm = (date) => (date ? moment(date).tz(TZ).format('HH:mm') : null);

// The state of a person now: out | in | done, the plan's day, punches
function stateOf(ctx, attendance, now) {
  const punches = attendance?.punches || [];
  const open = punches.some((p) => p.in && !p.out);
  const rule = ctx.rule;
  let late = 0;
  if (rule.kind === 'work' && !punches.length) late = Math.max(0, calc.minuteOfDay(now) - calc.toMinutes(rule.start));
  return { status: open ? 'in' : punches.length ? 'done' : 'out', punches, lateNow: late };
}

// ---- «حضوري» ------------------------------------------------------------------------------------

async function me(user, { now = new Date(), month } = {}) {
  const day = service.dayOf(now);
  const ctx = await service.contextFor(user, day);
  const attendance = await AttendanceDay.findOne({ user: user._id, day }).lean();
  const state = stateOf(ctx, attendance, now);
  const showWidget = !!ctx.settings.enabled && !!ctx.plan && ctx.plan.type !== 'none' && ctx.plan.widget !== false && ctx.rule.kind !== 'off';
  const requests = await HrRequest.find({ user: user._id, status: { $ne: 'canceled' } }).sort({ createdAt: -1 }).limit(30).lean();
  return {
    enabled: !!ctx.settings.enabled,
    day,
    serverTime: now,
    plan: ctx.plan,
    rule: ctx.rule,
    office: ctx.office ? { label: ctx.office.label, hasLocation: ctx.office.lat != null, radius: ctx.office.radius } : null,
    ...state,
    widget: showWidget,
    remind: { enabled: ctx.plan?.remind !== false, afterMinutes: ctx.settings.reminderMinutes },
    leave: ctx.settings.leave.enabled ? await service.leaveBalance(user._id, ctx.settings) : null,
    requests,
    card: await card(user._id, { month: validMonth(month), now }),
  };
}

// ---- The employee card ----------------------------------------------------------------------------

// loans: the loan balances read once for many cards (custody.balances('loan'))
async function card(userId, { month, now = new Date(), loans: givenLoans, bare = false } = {}) {
  const m = validMonth(month);
  const user = await User.findById(userId).lean();
  if (!user) return null;
  const employees = require('../accounting/services/employees');
  const { Adjustment } = require('../accounting/models/Employee');
  const person = await employees.get(String(userId)).catch(() => null);
  const adjustments = person ? await Adjustment.find({ employeeId: person._id, month: m, isCanceled: false }).sort({ day: 1 }).lean() : [];
  const sum = (rows) => rows.reduce((t, r) => t + Number(r.amount || 0), 0);
  const commissions = adjustments.filter((a) => a.kind === 'commission' && a.source !== 'overtime');
  const overtime = adjustments.filter((a) => a.kind === 'commission' && a.source === 'overtime');
  const deductions = adjustments.filter((a) => a.kind === 'deduction');
  let loan = null;
  try {
    const loans = givenLoans || await require('../accounting/services/custody').balances('loan');
    loan = loans.get(String(userId)) || { USD: 0, LYD: 0 };
  } catch (error) { loan = null; }
  const salary = Number(person?.baseSalary) || 0;
  const currency = person?.salaryCurrency || 'USD';

  // Attendance of the month up to today
  const today = service.dayOf(now);
  const days = monthDays(m).filter((d) => d <= today);
  const [attendance, suggestions, requests, holidays, leaveDays, plans] = await Promise.all([
    AttendanceDay.find({ user: userId, day: { $gte: `${m}-01`, $lte: `${m}-31` } }).lean(),
    HrSuggestion.find({ user: userId, day: { $gte: `${m}-01`, $lte: `${m}-31` } }).sort({ day: 1 }).lean(),
    HrRequest.find({ user: userId, day: { $gte: `${m}-01`, $lte: `${m}-31` }, status: { $ne: 'canceled' } }).sort({ day: 1 }).lean(),
    service.holidaySet(`${m}-01`, `${m}-31`),
    service.leaveSet(userId, `${m}-01`, `${m}-31`),
    service.plansOf(userId),
  ]);
  const settings = await service.getSettings();
  const byDay = new Map(attendance.map((a) => [a.day, a]));
  const stats = { workDays: 0, present: 0, absent: 0, lateMinutes: 0, lateDays: 0, permissions: 0, leaveDays: 0, open: 0 };
  const rows = days.map((d) => {
    const plan = calc.planFor(plans, d);
    const office = settings.offices[plan?.office || user.office || 'tripoli'];
    const rule = calc.dayRule({ day: d, plan, office, holidays, leaveDays });
    const a = byDay.get(d);
    const permissions = requests.filter((r) => r.day === d && r.kind === 'permission' && r.status === 'approved').map((r) => ({ from: r.from, to: r.until }));
    const result = rule.kind === 'off' ? null : calc.evaluateDay({ rule, punches: a?.punches || [], permissions, graceMinutes: settings.graceMinutes });
    if (rule.why === 'leave') stats.leaveDays += 1;
    if (rule.kind !== 'off') {
      stats.workDays += 1;
      if (a?.punches?.length) stats.present += 1;
      if (result?.absent && d < today) stats.absent += 1;
      if (result?.late) { stats.lateMinutes += result.late; stats.lateDays += 1; }
      if (result?.open && d < today) stats.open += 1;
    }
    stats.permissions += permissions.length;
    return {
      day: d, rule: { kind: rule.kind, why: rule.why, start: rule.start, end: rule.end },
      punches: (a?.punches || []).map((p) => ({ in: hm(p.in), out: hm(p.out), inside: p.inPlace?.inside ?? null, outside: p.inPlace?.inside === false || p.outPlace?.inside === false })),
      late: result?.late || 0, early: result?.early || 0, absent: !!(result?.absent && d < today), open: !!result?.open, worked: result?.worked || 0,
    };
  });

  const deductionTotal = sum(deductions);
  return {
    user: { _id: user._id, name: fullName(user), office: user.office || null, customerId: user.customerId || null },
    month: m,
    accounting: !!person,
    salary,
    currency,
    commissions: { total: sum(commissions), rows: commissions.map(pick) },
    overtime: { total: sum(overtime), currency: overtime[0]?.currency || settings.overtimeCurrency || 'LYD', rows: overtime.map(pick) },
    deductions: { total: deductionTotal, rows: deductions.map(pick) },
    loan,
    expectedNet: Math.round((salary - deductionTotal) * 100) / 100,
    attendance: { stats, days: rows.reverse() },
    suggestions: bare ? suggestions : await withCalc(suggestions),
    requests,
    plan: calc.planFor(plans, today),
  };
}
const withCalc = async (rows) => {
  const explained = await explainMany(rows);
  return rows.map((s) => ({ ...s, calc: explained.get(`${s.user}:${s.day.slice(0, 7)}`) || null }));
};
const pick = (a) => ({ _id: a._id, day: a.day, amount: a.amount, currency: a.currency, reason: a.reason, source: a.source || null, paid: !!a.salaryId || (a.paidMinor || 0) > 0 });

// ---- The HR admin ---------------------------------------------------------------------------------

const staffUsers = () => User.find(service.STAFF, { firstName: 1, lastName: 1, office: 1, customerId: 1, roles: 1 }).lean();

// Today, or any other day (day = YYYY-MM-DD): a past day shows who was absent instead of «not yet»
async function today({ now = new Date(), day: asked } = {}) {
  const current = service.dayOf(now);
  const day = asked || current;
  const isToday = day === current;
  const users = await staffUsers();
  const [attendance, activity] = await Promise.all([
    AttendanceDay.find({ day }).lean(),
    ActivityDay.find({ day }).lean(),
  ]);
  const att = new Map(attendance.map((a) => [String(a.user), a]));
  const act = new Map(activity.map((a) => [String(a.user), a]));
  const settings = await service.getSettings();
  const rows = [];
  for (const u of users) {
    const ctx = await service.contextFor(u, day);
    const a = att.get(String(u._id));
    const seen = act.get(String(u._id));
    const state = stateOf(ctx, a, now);
    const punches = a?.punches || [];
    const firstIn = punches[0]?.in || null;
    const late = ctx.rule.kind === 'work' && firstIn ? Math.max(0, calc.minuteOfDay(firstIn) - calc.toMinutes(ctx.rule.start)) : 0;
    rows.push({
      _id: u._id, name: fullName(u), office: u.office || null, plan: ctx.plan?.type || null, rule: { kind: ctx.rule.kind, why: ctx.rule.why, start: ctx.rule.start, end: ctx.rule.end },
      status: state.status, firstIn: hm(firstIn), lastOut: hm(punches.filter((p) => p.out).slice(-1)[0]?.out),
      late: late > settings.graceMinutes ? late : 0,
      notYet: isToday && ctx.rule.kind === 'work' && !punches.length && state.lateNow > settings.graceMinutes,
      absent: day < current && service.isOn(settings, day) && ctx.rule.kind === 'work' && !punches.length,
      outside: punches.some((p) => p.inPlace?.inside === false || p.outPlace?.inside === false),
      noLocation: punches.some((p) => p.inPlace && p.inPlace.inside == null && ctx.rule.checkLocation !== false && ctx.office?.lat != null),
      // The latest known reason the browser gave no place ('unknown' only when there is no other)
      placeError: (() => { const all = [...punches].reverse().flatMap((p) => [p.outPlace?.error, p.inPlace?.error]).filter(Boolean); return all.find((e) => e !== 'unknown') || all[0] || null; })(),
      activeNow: isToday && !!seen?.last && now - new Date(seen.last) <= ACTIVE_MS,
      firstSeen: hm(seen?.first), lastSeen: hm(seen?.last), activeMinutes: seen?.minutes || 0,
    });
  }
  const order = (r) => (r.notYet ? 0 : r.status === 'in' ? 1 : r.status === 'done' ? 2 : r.rule.kind === 'off' ? 4 : 3);
  rows.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
  return { day, rows };
}

async function review() {
  const [requests, suggestions] = await Promise.all([
    HrRequest.find({ status: 'pending' }).sort({ createdAt: 1 }).lean(),
    HrSuggestion.find({ status: 'suggested' }).sort({ day: -1 }).limit(500).lean(),
  ]);
  const ids = [...new Set([...requests, ...suggestions].map((r) => String(r.user)))];
  const names = new Map((await User.find({ _id: { $in: ids } }, { firstName: 1, lastName: 1 }).lean()).map((u) => [String(u._id), fullName(u)]));
  const named = (r) => ({ ...r, name: names.get(String(r.user)) || '' });
  const explained = await explainMany([...requests.filter((r) => r.kind === 'overtime'), ...suggestions]);
  const calcOf = (r) => explained.get(`${r.user}:${r.day.slice(0, 7)}`) || null;
  return {
    requests: requests.map((r) => {
      if (r.kind !== 'overtime') return named(r);
      const c = calcOf(r);
      // The amount that would go to the account if approved as asked
      const amount = c ? Math.round(((r.minutes || 0) / 60) * (c.overtimeHourly || 0)) : null;
      return { ...named(r), calc: c, amount };
    }),
    suggestions: suggestions.map((s) => ({ ...named(s), calc: calcOf(s) })),
  };
}

// One calculation per person and month (rates follow the month's work days)
async function explainMany(rows) {
  const out = new Map();
  for (const r of rows) {
    const key = `${r.user}:${r.day.slice(0, 7)}`;
    if (!out.has(key)) out.set(key, await service.explain(r.user, r.day).catch(() => null));
  }
  return out;
}

async function reviewCount() {
  const [requests, suggestions] = await Promise.all([
    HrRequest.countDocuments({ status: 'pending' }),
    HrSuggestion.countDocuments({ status: 'suggested' }),
  ]);
  return { requests, suggestions, total: requests + suggestions };
}

async function people({ month, now = new Date() } = {}) {
  const users = await staffUsers();
  const loans = await require('../accounting/services/custody').balances('loan').catch(() => new Map());
  // Several cards at a time: a long staff list stays quick without flooding the database
  const one = async (u) => {
    const c = await card(u._id, { month, now, loans, bare: true });
    return ({
      _id: u._id, name: c.user.name, office: u.office || null, plan: c.plan?.type || null, salary: c.salary, currency: c.currency,
      commissions: c.commissions.total, overtime: c.overtime.total, deductions: c.deductions.total, loan: c.loan, expectedNet: c.expectedNet,
      stats: c.attendance.stats, pending: c.suggestions.filter((s) => s.status === 'suggested').length,
    });
  };
  const rows = [];
  for (let i = 0; i < users.length; i += 6) rows.push(...await Promise.all(users.slice(i, i + 6).map(one)));
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

async function attendanceLog({ from, to, userId } = {}) {
  const end = service.isDay(to) ? to : service.dayOf();
  const start = service.isDay(from) ? from : moment.tz(end, DAY, TZ).subtract(6, 'days').format(DAY);
  const filter = { day: { $gte: start, $lte: end }, ...(mongoose.isValidObjectId(userId) ? { user: userId } : {}) };
  const rows = await AttendanceDay.find(filter).sort({ day: -1 }).limit(2000).lean();
  const names = new Map((await User.find({ _id: { $in: [...new Set(rows.map((r) => String(r.user)))] } }, { firstName: 1, lastName: 1 }).lean()).map((u) => [String(u._id), fullName(u)]));
  return {
    from: start, to: end,
    rows: rows.map((r) => ({
      _id: r._id, user: r.user, name: names.get(String(r.user)) || '', day: r.day,
      punches: r.punches.map((p) => ({ in: hm(p.in), out: hm(p.out), inPlace: p.inPlace || null, outPlace: p.outPlace || null, byAdmin: !!p.by })),
      history: (r.history || []).map((h) => ({ at: h.at, note: h.note })),
    })),
  };
}

async function logins({ from, to, userId, failedOnly } = {}) {
  const end = service.isDay(to) ? moment.tz(to, DAY, TZ).endOf('day') : moment().tz(TZ).endOf('day');
  const start = service.isDay(from) ? moment.tz(from, DAY, TZ).startOf('day') : end.clone().subtract(6, 'days').startOf('day');
  const filter = { at: { $gte: start.toDate(), $lte: end.toDate() }, ...(mongoose.isValidObjectId(userId) ? { user: userId } : {}), ...(failedOnly === 'true' || failedOnly === true ? { ok: false } : {}) };
  const rows = await LoginLog.find(filter).sort({ at: -1 }).limit(1000).lean();
  const names = new Map((await User.find({ _id: { $in: [...new Set(rows.filter((r) => r.user).map((r) => String(r.user)))] } }, { firstName: 1, lastName: 1 }).lean()).map((u) => [String(u._id), fullName(u)]));
  return { rows: rows.map((r) => ({ ...r, name: r.user ? names.get(String(r.user)) || '' : '' })) };
}

// Per person and day: first and last activity, minutes active, and the check-in beside it
async function activity({ from, to } = {}) {
  const end = service.isDay(to) ? to : service.dayOf();
  const start = service.isDay(from) ? from : moment.tz(end, DAY, TZ).subtract(6, 'days').format(DAY);
  const [rows, att] = await Promise.all([
    ActivityDay.find({ day: { $gte: start, $lte: end } }).sort({ day: -1 }).lean(),
    AttendanceDay.find({ day: { $gte: start, $lte: end } }).lean(),
  ]);
  const ins = new Map(att.map((a) => [`${a.user}:${a.day}`, a.punches?.[0]?.in || null]));
  const names = new Map((await User.find({ _id: { $in: [...new Set(rows.map((r) => String(r.user)))] } }, { firstName: 1, lastName: 1 }).lean()).map((u) => [String(u._id), fullName(u)]));
  return {
    from: start, to: end,
    rows: rows.map((r) => {
      const checkIn = ins.get(`${r.user}:${r.day}`);
      return { user: r.user, name: names.get(String(r.user)) || '', day: r.day, first: hm(r.first), last: hm(r.last), minutes: r.minutes, checkIn: hm(checkIn), gap: checkIn && r.first ? Math.round((new Date(r.first) - new Date(checkIn)) / 60000) : null };
    }),
  };
}

module.exports = { me, card, today, review, reviewCount, explainMany, people, attendanceLog, logins, activity };
