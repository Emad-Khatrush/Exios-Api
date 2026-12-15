// Which customers need a call today, and why (owner 2026-12-15). Reads the customer analyses' dataset
// (orders, ratings, points). Each rule looks at a window of a week, so a day the server was down is
// caught the next day; the planner (plan.js) then drops anyone already called or with a task open.
const { AUTO_REASONS, DEFAULT_SETTINGS } = require('./defaults');
const { factsFor } = require('./guide');
const { DAY_MS, daysBetween, visits, visitStarts } = require('../customerAnalytics/util');

const WINDOW_DAYS = 7;

// A number of days as Arabic says it: يوم واحد، يومين، 3–10 أيام، 11 يوماً فأكثر
const daysText = (n) => (n === 1 ? 'يوم واحد' : n === 2 ? 'يومين' : n >= 3 && n <= 10 ? `${n} أيام` : `${n} يوماً`);
const MIN_RISK_DAYS = 30; // as the «stopped customers» analysis
const LOST_DAYS = 90;

const inWindow = (date, now, afterDays) => {
  const end = now.getTime() - afterDays * DAY_MS;
  return date.getTime() <= end && date.getTime() > end - WINDOW_DAYS * DAY_MS;
};

const firstHandedAt = (c) => {
  let first = null;
  for (const o of c.orders) for (const p of o.packages) if (p.deliveredAt && (!first || p.deliveredAt < first)) first = p.deliveredAt;
  return first;
};

// Who dealt with the customer (owner 2026-12-15): whoever opened their latest purchase order. A shipping
// invoice is typed by data entry, not by the person who talks to the customer, so it names nobody: the
// call then goes to the least busy employee of the order's office (plan.js).
const contactOf = (c) => {
  for (let i = c.orders.length - 1; i >= 0; i -= 1) if (c.orders[i].kind === 'purchase' && c.orders[i].madeBy) return c.orders[i].madeBy;
  return null;
};

// The office that calls the customer: their latest order's; a customer with no order yet (signed up only)
// by their city: the east to Benghazi, everywhere else to Tripoli (owner 2026-12-15)
// (the list is the manager's, in the settings). A city typed in Arabic counts as its key.
const ARABIC_CITY = {
  'طرابلس': 'tripoli', 'بنغازي': 'benghazi', 'مصراتة': 'misrata', 'الزاوية': 'zawiya', 'البيضاء': 'bayda', 'طبرق': 'tobruk', 'اجدابيا': 'ajdabiya',
  'أجدابيا': 'ajdabiya', 'زليتن': 'zliten', 'درنة': 'derna', 'سبها': 'sabha', 'صبراتة': 'sabratha', 'الكفرة': 'kufra', 'المرج': 'marj', 'سرت': 'sirte',
};
const cityKey = (city) => {
  const text = String(city || '').trim();
  return ARABIC_CITY[text] || text.toLowerCase();
};
const officeOf = (c, benghaziCities = DEFAULT_SETTINGS.benghaziCities) => {
  const last = c.orders[c.orders.length - 1];
  if (last?.office) return last.office;
  return (benghaziCities || []).includes(cityKey(c.city)) ? 'benghazi' : 'tripoli';
};

const CHECKS = {
  // Their first shipment reached them a week ago and they have not come back yet
  newCustomer(c, { now, rule }) {
    if (c.preSystem || !c.orders.length || visits(c.orders) > 1) return null;
    const handed = firstHandedAt(c);
    if (!handed || !inWindow(handed, now, rule.afterDays)) return null;
    return { since: new Date(0), why: `وصلته أول شحنة قبل ${daysText(daysBetween(handed, now))}، ولم يطلب بعدها` };
  },
  // Silent longer than twice their own habit (at least 30 days), not yet lost (90 days). The habit is
  // counted between visits: several packages the same week are one purchase (as the analyses count)
  atRisk(c, { now }) {
    const starts = visitStarts(c.orders);
    if (starts.length < 2) return null;
    const last = c.orders[c.orders.length - 1];
    const gap = (starts[starts.length - 1] - starts[0]) / DAY_MS / (starts.length - 1);
    const since = daysBetween(last.at, now);
    if (since > LOST_DAYS || since <= Math.max(2 * gap, MIN_RISK_DAYS)) return null;
    return { since: last.at, why: `لم يطلب منذ ${daysText(since)}، وعادته كل ${daysText(Math.round(gap))}` };
  },
  // Rated us low this week (the latest low rating)
  lowRating(c, { now, rule, ratings }) {
    const low = (ratings.get(c.id) || [])
      .filter((r) => r.value <= rule.maxRating && inWindow(r.at, now, 0))
      .sort((a, b) => b.at - a.at)[0];
    if (!low) return null;
    return { since: low.at, why: `قيّم بـ ${low.value} من 5`, rating: { value: low.value, comment: low.comment || '' } };
  },
  // Signed up a couple of days ago and sent nothing
  noOrder(c, { now, rule }) {
    if (c.orders.length || !c.createdAt || !inWindow(c.createdAt, now, rule.afterDays)) return null;
    return { since: new Date(0), why: `سجّل قبل ${daysText(daysBetween(c.createdAt, now))} ولم يرسل أي طلب` };
  },
};

// ratings: [{ user, at, value (1..5), comment }]
function candidates(dataset, { now = new Date(), settings, ratings = [] }) {
  const byUser = new Map();
  for (const r of ratings) {
    const id = String(r.user);
    byUser.set(id, [...(byUser.get(id) || []), { ...r, at: new Date(r.at) }]);
  }
  const rows = [];
  for (const c of dataset.customers) {
    if (!c.phone || c.isCompany) continue;
    for (const reason of AUTO_REASONS) {
      const rule = settings.rules[reason];
      if (!rule?.enabled) continue;
      const hit = CHECKS[reason](c, { now, rule, ratings: byUser });
      if (!hit) continue;
      rows.push({
        customerId: c.id,
        reason,
        why: hit.why,
        // A task of the same reason made since then already covered this event (plan.js)
        since: hit.since,
        rating: hit.rating,
        name: c.name,
        customerCode: c.customerId,
        phone: c.phone,
        office: officeOf(c, settings.benghaziCities),
        madeBy: contactOf(c),
        facts: factsFor(c, { rating: hit.rating }),
      });
      break; // one reason per customer, the first in AUTO_REASONS order
    }
  }
  return rows;
}

module.exports = { candidates, daysText, contactOf, officeOf, WINDOW_DAYS };
