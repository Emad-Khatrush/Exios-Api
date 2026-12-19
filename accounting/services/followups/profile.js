// The customer's profile on each call card (owner 2026-12-19): what the employee should see before
// calling to understand the customer — air or sea and how much, the last shipment and its date, the
// purchase service, packages not yet handed over, what they spent, and their habit. Read from the
// customer analyses' dataset (orders oldest first); nothing is guessed when a figure is missing.
const { DAY_MS, daysBetween, visitStarts } = require('../customerAnalytics/util');

const RECENT = 5;
// A package not handed over counts as «still open» only on recent orders: older ones were handed
// before the system recorded hand-overs
const OPEN_DAYS = 120;

const round = (n, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;
const sum = (rows, fn) => rows.reduce((total, row) => total + fn(row), 0);
const kgOf = (o) => sum(o.packages, (p) => p.kg || 0);
const cbmOf = (o) => sum(o.packages, (p) => p.cbm || 0);
const received = (p) => p.stage ? p.stage === 'received' : !!p.deliveredAt;
const handedOf = (o) => o.packages.filter(received).length;
const lastHanded = (o) => {
  const dates = o.packages.map((p) => p.deliveredAt).filter(Boolean);
  return dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null;
};

const orderRow = (o) => ({
  at: o.at,
  kind: o.kind,
  method: o.method,
  packages: o.packages.length,
  kg: round(kgOf(o), 2),
  cbm: round(cbmOf(o), 3),
  handed: handedOf(o),
  deliveredAt: lastHanded(o),
  valueCents: o.valueCents,
});

function profileOf(c, { now = new Date() } = {}) {
  const orders = c.orders || [];
  const last = orders[orders.length - 1] || null;
  const airOrders = orders.filter((o) => o.method === 'air');
  const seaOrders = orders.filter((o) => o.method === 'sea');
  const purchases = orders.filter((o) => o.kind === 'purchase');
  const kg = round(sum(orders, kgOf), 2);
  const cbm = round(sum(orders, cbmOf), 3);
  const starts = visitStarts(orders);
  const t = now.getTime();
  const within = (from, to) => orders.filter((o) => t - o.at.getTime() >= from * DAY_MS && t - o.at.getTime() < to * DAY_MS).length;
  const openOrders = orders.filter((o) => t - o.at.getTime() <= OPEN_DAYS * DAY_MS && o.packages.some((p) => !received(p)));
  const openPackages = openOrders.flatMap((o) => o.packages.filter((p) => !received(p)));
  const at = (stage) => openPackages.filter((p) => p.stage === stage).length;
  const main = !airOrders.length && !seaOrders.length ? null
    : airOrders.length === seaOrders.length ? 'both'
      : airOrders.length > seaOrders.length ? 'air' : 'sea';

  return {
    since: c.createdAt || null,
    firstOrderAt: orders[0]?.at || null,
    orders: orders.length,
    visits: starts.length,
    // Days between visits on average (several packages the same week are one visit)
    habitDays: starts.length >= 2 ? Math.round((starts[starts.length - 1] - starts[0]) / DAY_MS / (starts.length - 1)) : null,
    daysSinceLast: last ? daysBetween(last.at, now) : null,
    main,
    air: { orders: airOrders.length, kg, avgKg: airOrders.length ? round(kg / airOrders.length) : null, lastAt: airOrders[airOrders.length - 1]?.at || null },
    sea: { orders: seaOrders.length, cbm, lastAt: seaOrders[seaOrders.length - 1]?.at || null },
    purchase: { orders: purchases.length, totalCents: sum(purchases, (o) => o.purchaseCents || 0), lastAt: purchases[purchases.length - 1]?.at || null },
    last: last ? orderRow(last) : null,
    // Packages of the last months not received yet, and where they are
    open: { packages: openPackages.length, libya: at('libya'), abroad: at('abroad'), waiting: at('waiting'), since: openOrders[0]?.at || null },
    spent: {
      totalCents: sum(orders, (o) => o.valueCents || 0),
      last12Cents: sum(orders.filter((o) => t - o.at.getTime() <= 365 * DAY_MS), (o) => o.valueCents || 0),
    },
    // Orders in the last 90 days against the 90 before: is the customer slowing down
    trend: { last90: within(0, 90), prev90: within(90, 180) },
    points: Math.round((c.loyalty?.earned || 0) - (c.loyalty?.redeemed || 0)),
    rating: c.rating || null,
    recent: orders.slice(-RECENT).reverse().map(orderRow),
  };
}

module.exports = { profileOf };
