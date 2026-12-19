// HR (owner 2026-12-19): the pure rules, no database. Which plan applies on a day, what the day asks of
// the employee, what happened (late, early leave, absence, short of a quota) after the grace and the
// approved permissions, and the amounts — always whole numbers, and only ever SUGGESTED: the admin
// decides. Overtime is never found here from the punches: only an approved request has an amount.
const moment = require('moment-timezone');

const TZ = 'Africa/Tripoli';
const DAY = 'YYYY-MM-DD';

const toMinutes = (hm) => {
  const [h, m] = String(hm || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};
// A moment of the day as minutes since midnight, Libya time
const minuteOfDay = (date) => {
  const t = moment(date).tz(TZ);
  return t.hours() * 60 + t.minutes();
};
const weekday = (day) => moment.tz(day, DAY, TZ).day();
const span = (hours) => {
  const start = toMinutes(hours?.start);
  const end = toMinutes(hours?.end);
  return start != null && end != null && end > start ? { start: hours.start, end: hours.end, minutes: end - start } : null;
};

// The plan in force on a day: the latest that started on or before it
function planFor(plans = [], day) {
  return [...plans].filter((p) => p.from <= day).sort((a, b) => (a.from < b.from ? 1 : -1))[0] || null;
}

// The hours a plan gives a weekday: its own days, else (office and remote) the office's
const hoursOf = (plan, office, wd) => {
  const own = plan.days && Object.keys(plan.days).length ? plan.days : null;
  if (own) return span(own[wd]);
  return ['office', 'remote', 'flexible'].includes(plan.type) ? span(office?.days?.[wd]) : null;
};

// What the day asks: { kind: 'off', why } | { kind: 'work', start, end, minutes } | { kind: 'quota', minutes },
// with `suggest` (deductions may be suggested) and `checkLocation`
function dayRule({ day, plan, office, holidays = new Set(), leaveDays = new Set() }) {
  if (!plan || plan.type === 'none') return { kind: 'off', why: 'none' };
  if (holidays.has(day)) return { kind: 'off', why: 'holiday' };
  if (leaveDays.has(day)) return { kind: 'off', why: 'leave' };
  const hours = hoursOf(plan, office, weekday(day));
  if (!hours) return { kind: 'off', why: 'weekend' };
  const remote = plan.type === 'remote';
  const flags = {
    suggest: remote ? plan.suggestDeductions === true : plan.suggestDeductions !== false,
    checkLocation: remote ? false : plan.checkLocation !== false,
  };
  if (plan.type === 'flexible') {
    const daily = Number(plan.dailyHours) > 0 ? Math.round(Number(plan.dailyHours) * 60) : hours.minutes;
    return { kind: 'quota', minutes: daily, ...flags };
  }
  return { kind: 'work', ...hours, ...flags };
}

// Minutes of [a, b] covered by the permissions (each { from, to } as HH:mm)
const excused = (a, b, permissions = []) => permissions.reduce((sum, p) => {
  const from = Math.max(a, toMinutes(p.from));
  const to = Math.min(b, toMinutes(p.to));
  return sum + Math.max(0, to - from);
}, 0);

// What happened: { late, early, absent, open, worked, short }, in minutes, after the grace
function evaluateDay({ rule, punches = [], permissions = [], graceMinutes = 15 }) {
  const sorted = [...punches].filter((p) => p.in).sort((a, b) => new Date(a.in) - new Date(b.in));
  const open = sorted.some((p) => !p.out);
  const worked = sorted.filter((p) => p.out).reduce((sum, p) => sum + Math.max(0, Math.round((new Date(p.out) - new Date(p.in)) / 60000)), 0);
  const out = { late: 0, early: 0, absent: false, open, worked, short: 0 };
  if (!rule || rule.kind === 'off') return out;

  if (rule.kind === 'quota') {
    if (!sorted.length) return { ...out, absent: true };
    const short = rule.minutes - worked;
    return { ...out, short: !open && short > graceMinutes ? short : 0 };
  }

  const start = toMinutes(rule.start);
  const end = toMinutes(rule.end);
  if (!sorted.length) return { ...out, absent: excused(start, end, permissions) < end - start };
  const firstIn = minuteOfDay(sorted[0].in);
  const late = Math.max(0, firstIn - start) - excused(start, firstIn, permissions);
  out.late = late > graceMinutes ? late : 0;
  const last = sorted[sorted.length - 1];
  if (!open && last.out) {
    const lastOut = minuteOfDay(last.out);
    const early = Math.max(0, end - lastOut) - excused(lastOut, end, permissions);
    out.early = early > graceMinutes ? early : 0;
  }
  return out;
}

// The days a plan works in a month (weekends and holidays left out): what a day's pay is counted on
function workDays({ month, plan, office, holidays = new Set() }) {
  const first = moment.tz(`${month}-01`, DAY, TZ);
  let count = 0;
  for (let d = first.clone(); d.month() === first.month(); d.add(1, 'day')) {
    const rule = dayRule({ day: d.format(DAY), plan, office, holidays });
    if (rule.kind !== 'off') count += 1;
  }
  return count;
}

// The pay of a day and of a minute, from the monthly salary
function rates({ salary, workDays: days, dayMinutes }) {
  const day = days > 0 ? Number(salary) / days : 0;
  return { day, minute: dayMinutes > 0 ? day / dayMinutes : 0, dayMinutes };
}

// The deductions to suggest for a day: whole numbers, nothing under 1
function suggestionsFor(result, r) {
  const rows = [];
  const add = (kind, minutes, amount) => {
    const whole = Math.round(amount);
    if (whole >= 1) rows.push({ kind, minutes, amount: whole });
  };
  if (result.absent) {
    add('absence', r.dayMinutes, r.day);
    return rows;
  }
  if (result.late) add('late', result.late, result.late * r.minute);
  if (result.early) add('early', result.early, result.early * r.minute);
  if (result.short) add('short', result.short, result.short * r.minute);
  return rows;
}

// Overtime is a fixed amount an hour the admin chooses (owner 2026-12-19: "10 دينار a hour"), not a share of the salary
const overtimeAmount = ({ minutes, hourly }) => Math.round((minutes / 60) * (Number(hourly) || 0));

// Metres between two points (haversine)
function distance(a, b) {
  const R = 6371000;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

// Where the phone was against the office: inside (true), outside (false) or unknown (null: no
// location given, or no office location set)
function placeCheck(place, office) {
  // null / '' are "no location", never the point 0,0 (Number(null) is 0)
  const coord = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
  const valid = place && Number.isFinite(coord(place.lat)) && Number.isFinite(coord(place.lng));
  if (!valid) return { inside: null };
  const point = { lat: Number(place.lat), lng: Number(place.lng), accuracy: Number(place.accuracy) || null };
  if (!office || !Number.isFinite(coord(office.lat)) || !Number.isFinite(coord(office.lng))) return { ...point, distance: null, inside: null };
  const d = distance(point, { lat: Number(office.lat), lng: Number(office.lng) });
  return { ...point, distance: d, inside: d <= (Number(office.radius) || 150) };
}

module.exports = { TZ, toMinutes, minuteOfDay, planFor, dayRule, evaluateDay, workDays, rates, suggestionsFor, overtimeAmount, distance, placeCheck };
