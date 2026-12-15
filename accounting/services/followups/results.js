// Whether the calls work (owner 2026-12-15). A customer «returned» when they ordered within
// successDays of the task. Called customers are compared with the comparison group (left uncalled):
// the difference is what the calls bring. Every called task counts, also those never made, so the
// comparison stays fair. Only tasks old enough to judge count; the rest are «waiting».
const { DAY_MS } = require('../customerAnalytics/util');

const MIN_SAMPLE = 30;

// ordersBy: Map(customerId -> [Date])
const returnedAfter = (ordersBy, customer, from, successDays) => {
  const start = new Date(from).getTime();
  const end = start + successDays * DAY_MS;
  return (ordersBy.get(String(customer)) || []).some((d) => {
    const at = new Date(d).getTime();
    return at > start && at <= end;
  });
};
const rate = (part, whole) => (whole > 0 ? part / whole : null);
const isMature = (from, now, successDays) => new Date(from).getTime() + successDays * DAY_MS <= now.getTime();

// Per reason: { called: { tasks, returned, rate }, holdout: {…}, liftPoints, waiting }
function effect(tasks, ordersBy, { now = new Date(), successDays }) {
  const out = {};
  for (const t of tasks) {
    const r = out[t.reason] || (out[t.reason] = { called: { tasks: 0, returned: 0, rate: null }, holdout: { tasks: 0, returned: 0, rate: null }, liftPoints: null, waiting: 0 });
    if (!isMature(t.createdAt, now, successDays)) { r.waiting += 1; continue; }
    const group = t.holdout ? r.holdout : r.called;
    group.tasks += 1;
    if (returnedAfter(ordersBy, t.customer, t.createdAt, successDays)) group.returned += 1;
  }
  for (const r of Object.values(out)) {
    r.called.rate = rate(r.called.returned, r.called.tasks);
    r.holdout.rate = rate(r.holdout.returned, r.holdout.tasks);
    r.liftPoints = r.called.rate != null && r.holdout.rate != null ? Math.round((r.called.rate - r.holdout.rate) * 100) : null;
  }
  return out;
}

// The comparison group's return rate over every reason, the yardstick for each employee
function holdoutRate(effects) {
  let tasks = 0;
  let returned = 0;
  for (const r of Object.values(effects)) { tasks += r.holdout.tasks; returned += r.holdout.returned; }
  return rate(returned, tasks);
}

// Per employee: tasks, done, overdue, judged (done, first call old enough), returned, rate, avgHours
function employeeStats(tasks, ordersBy, { now = new Date(), successDays }) {
  const out = new Map();
  for (const t of tasks) {
    if (t.holdout || !t.assignee) continue;
    const id = String(t.assignee);
    const s = out.get(id) || { tasks: 0, done: 0, overdue: 0, judged: 0, returned: 0, rate: null, avgHours: null, hours: [] };
    s.tasks += 1;
    if (t.status === 'open' && t.dueAt && new Date(t.dueAt) < now) s.overdue += 1;
    if (t.status === 'done') {
      s.done += 1;
      if (t.doneAt) s.hours.push((new Date(t.doneAt) - new Date(t.createdAt)) / 3600000);
      const firstCall = t.calls?.[0]?.at || t.doneAt || t.createdAt;
      if (isMature(firstCall, now, successDays)) {
        s.judged += 1;
        if (returnedAfter(ordersBy, t.customer, firstCall, successDays)) s.returned += 1;
      }
    }
    out.set(id, s);
  }
  for (const s of out.values()) {
    s.rate = rate(s.returned, s.judged);
    s.avgHours = s.hours.length ? Math.round(s.hours.reduce((a, b) => a + b, 0) / s.hours.length) : null;
    delete s.hours;
  }
  return out;
}

const ANSWERED = new Set(['promised', 'notNow', 'complained']);

// The rates an employee (or the whole team) sees about their calls (owner 2026-12-15: what the work
// gives in sales). salesBy: Map(customerId -> [{ at, valueCents, shippingCents }]). Comparison tasks left out.
// - onTimeRate: done by the due date, of the tasks done
// - answerRate / promiseRate: calls answered, of all calls; promises, of the answered calls
// - returnRate: ordered within successDays of the first call, of the done tasks old enough to judge
// - orders / valueCents / shippingCents: what customers ordered within successDays after the first call
function callMetrics(tasks, salesBy, { now = new Date(), successDays }) {
  const m = { tasks: 0, done: 0, onTime: 0, calls: 0, answered: 0, promised: 0, judged: 0, returned: 0, orders: 0, valueCents: 0, shippingCents: 0, byReason: {} };
  for (const t of tasks) {
    if (t.holdout) continue;
    const r = m.byReason[t.reason] || (m.byReason[t.reason] = { tasks: 0, done: 0, judged: 0, returned: 0, rate: null });
    m.tasks += 1; r.tasks += 1;
    for (const call of t.calls || []) {
      m.calls += 1;
      if (ANSWERED.has(call.outcome)) m.answered += 1;
      if (call.outcome === 'promised') m.promised += 1;
    }
    if (t.status !== 'done') continue;
    m.done += 1; r.done += 1;
    if (t.doneAt && t.dueAt && new Date(t.doneAt) <= new Date(t.dueAt)) m.onTime += 1;
    const first = t.calls?.[0]?.at;
    if (!first) continue;
    const start = new Date(first).getTime();
    const end = start + successDays * DAY_MS;
    const after = (salesBy.get(String(t.customer)) || []).filter((o) => new Date(o.at).getTime() > start && new Date(o.at).getTime() <= end);
    m.orders += after.length;
    for (const o of after) { m.valueCents += o.valueCents || 0; m.shippingCents += o.shippingCents || 0; }
    if (isMature(first, now, successDays)) {
      m.judged += 1; r.judged += 1;
      if (after.length) { m.returned += 1; r.returned += 1; }
    }
  }
  for (const r of Object.values(m.byReason)) r.rate = rate(r.returned, r.judged);
  return {
    ...m,
    onTimeRate: rate(m.onTime, m.done),
    answerRate: rate(m.answered, m.calls),
    promiseRate: rate(m.promised, m.answered),
    returnRate: rate(m.returned, m.judged),
  };
}

// good / watch / help. Returns are judged only from 30 calls on.
function employeeStatus(s, { holdoutRate: base }) {
  const due = s.done + s.overdue;
  const completion = due ? s.done / due : 1;
  const judged = s.judged >= MIN_SAMPLE && base != null && s.rate != null;
  if (completion < 0.5) return 'help';
  if (judged && s.rate < base) return 'help';
  if (s.overdue >= 3 || completion < 0.8) return 'watch';
  if (judged && s.rate - base < 0.05) return 'watch';
  return 'good';
}

const pct = (x) => `${Math.round(x * 100)}%`;

// The short paragraph at the top of the employee's page
function summaryText(s, { holdoutRate: base }) {
  if (!s.tasks) return 'لا توجد مهام بعد.';
  const parts = [`أنجزت ${s.done} من ${s.tasks} مهمة (${pct(s.done / s.tasks)}).`];
  if (s.judged >= MIN_SAMPLE && s.rate != null) {
    if (base == null) parts.push(`رجع ${s.returned} ممن اتصلت بهم (${pct(s.rate)}).`);
    else {
      const verdict = s.rate - base >= 0.05 ? 'اتصالاتك تجلب نتيجة.'
        : s.rate >= base ? 'الفرق صغير حتى الآن.'
          : 'عملاؤك يرجعون أقل ممن لم نتصل بهم: راجع طريقة الاتصال مع المدير.';
      parts.push(`رجع ${s.returned} ممن اتصلت بهم (${pct(s.rate)})، مقابل ${pct(base)} ممن لم نتصل بهم: ${verdict}`);
    }
  } else {
    parts.push(`العدد ما زال قليلاً للحكم على نسبة الرجوع (${s.judged} من ${MIN_SAMPLE} اتصالاً).`);
  }
  if (s.overdue === 1) parts.push('عندك مهمة متأخرة واحدة، ابدأ بها.');
  else if (s.overdue > 1) parts.push(`عندك ${s.overdue} مهام متأخرة، ابدأ بها.`);
  return parts.join(' ');
}

module.exports = { effect, holdoutRate, callMetrics, employeeStats, employeeStatus, summaryText, returnedAfter, MIN_SAMPLE };
