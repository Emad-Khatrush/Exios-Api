// Turns the customers who need a call into tasks (owner 2026-12-15): leaves out anyone with a task
// open, contacted lately or who asked not to be called; draws the comparison group (10% left
// uncalled); gives each call to the employee who dealt with the customer (their purchase orders), else the
// least busy one in the office of their latest order.
const crypto = require('crypto');
const moment = require('moment-timezone');
const { TZ, DAY_MS } = require('../customerAnalytics/util');

// The same key always lands on the same side
function inHoldout(key, pct) {
  if (!(pct > 0)) return false;
  const n = parseInt(crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 8), 16);
  return (n / 0x100000000) * 100 < pct;
}

// holders: [{ id, office }] the staff given the follow-up permission; load: Map(id -> open tasks)
function pickAssignee({ madeBy, office }, holders, load) {
  if (madeBy && holders.some((h) => h.id === madeBy)) return madeBy;
  const local = holders.filter((h) => h.office && h.office === office);
  const pool = local.length ? local : holders;
  if (!pool.length) return null;
  return [...pool].sort((a, b) => (load.get(a.id) || 0) - (load.get(b.id) || 0) || a.id.localeCompare(b.id))[0].id;
}

// existing: the customers' earlier tasks { customer, status, createdAt, lastContactAt, holdout }
function plan(cands, { now = new Date(), settings, existing = [], blocked = new Set(), holders = [] }) {
  const open = new Set();
  const lastTouch = new Map();
  const load = new Map();
  const byCustomer = new Map();
  for (const t of existing) {
    const id = String(t.customer);
    byCustomer.set(id, [...(byCustomer.get(id) || []), t]);
    if (t.status === 'open') {
      open.add(id);
      if (t.assignee) load.set(String(t.assignee), (load.get(String(t.assignee)) || 0) + 1);
    }
    // A comparison customer is kept out of calls until their result is known
    const quiet = t.holdout ? settings.successDays : settings.quietDays;
    const until = new Date(t.lastContactAt || t.createdAt).getTime() + quiet * DAY_MS;
    if (until > (lastTouch.get(id) || 0)) lastTouch.set(id, until);
  }
  const day = moment(now).tz(TZ).format('YYYY-MM-DD');
  const skipped = { open: 0, recent: 0, blocked: 0, handled: 0 };
  const tasks = [];
  const taken = new Set();
  for (const c of cands) {
    const id = String(c.customerId);
    if (taken.has(id)) continue;
    if (blocked.has(id)) { skipped.blocked += 1; continue; }
    if (open.has(id)) { skipped.open += 1; continue; }
    // The same event already had its call (one silence, one first delivery, one sign-up, one rating)
    if (c.since && (byCustomer.get(id) || []).some((t) => t.reason === c.reason && new Date(t.createdAt) >= new Date(c.since))) { skipped.handled += 1; continue; }
    if ((lastTouch.get(id) || 0) > now.getTime()) { skipped.recent += 1; continue; }
    taken.add(id);
    const key = c.key || `auto:${c.reason}:${id}:${day}`;
    const holdout = inHoldout(`${c.reason}:${id}:${day}`, settings.holdoutPct);
    const script = settings.scripts?.[c.reason] || {};
    const dueDays = c.dueDays ?? settings.rules?.[c.reason]?.dueDays ?? 3;
    const assignee = holdout ? null : pickAssignee({ madeBy: c.madeBy, office: c.office }, holders, load);
    if (assignee) load.set(assignee, (load.get(assignee) || 0) + 1);
    tasks.push({
      key,
      customer: id,
      customerName: c.name || '',
      customerCode: c.customerCode || null,
      phone: c.phone || null,
      office: c.office || null,
      reason: c.reason,
      campaign: c.campaign || null,
      why: c.why || '',
      facts: c.facts || [],
      goal: c.goal || script.goal || '',
      points: c.points || script.points || [],
      holdout,
      assignee,
      status: holdout ? 'holdout' : 'open',
      dueAt: new Date(now.getTime() + dueDays * DAY_MS),
      createdAt: now,
      calls: [],
    });
  }
  return { tasks, skipped };
}

module.exports = { plan, inHoldout, pickAssignee };
