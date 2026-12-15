// sales — ملخص المبيعات (owner 2026-12-15): what was sold in the period, month by month and by office.
// Shipping revenue (weight x price, what the company earns on shipping) is kept apart from the
// purchase invoices (the goods bought for the customer: a large amount on which the company earns a
// small commission). Air in KG, sea in CBM, as the packages are billed. Orders are dated when opened.
const { period, inPeriod, monthKey, monthRange, ordersOf, ratio, visits } = require('../util');

const OFFICE_ORDER = ['tripoli', 'benghazi'];
const round2 = (x) => Math.round(x * 100) / 100;
const blank = () => ({ orders: 0, customers: 0, newCustomers: 0, visits: 0, shippingCents: 0, purchaseCents: 0, airKg: 0, seaCbm: 0 });

// Adds one order to a group's figures
function addOrder(g, o) {
  g.orders += 1;
  g.shippingCents += o.shippingCents;
  g.purchaseCents += o.purchaseCents;
  for (const pkg of o.packages || []) {
    g.airKg += pkg.kg || 0;
    g.seaCbm += pkg.cbm || 0;
  }
}

const finish = (g) => ({
  ...g,
  valueCents: g.shippingCents + g.purchaseCents,
  airKg: round2(g.airKg),
  seaCbm: round2(g.seaCbm),
  avgShippingPerCustomerCents: g.customers ? Math.round(ratio(g.shippingCents, g.customers)) : null,
});

module.exports = function sales(dataset, query = {}) {
  const p = period(query);
  const totals = blank();
  const months = new Map(monthRange(monthKey(p.from), monthKey(p.to)).map((m) => [m, { month: m, ...blank() }]));
  const offices = new Map();

  for (const c of dataset.customers) {
    const own = ordersOf(c, query.office);
    const inside = own.filter((o) => inPeriod(o.at, p));
    if (!inside.length) continue;
    totals.customers += 1;
    totals.visits += visits(inside);
    const isNew = !c.preSystem && inPeriod(own[0].at, p);
    if (isNew) {
      totals.newCustomers += 1;
      months.get(monthKey(own[0].at)).newCustomers += 1;
    }
    const seenMonths = new Set();
    const seenOffices = new Set();
    for (const o of inside) {
      addOrder(totals, o);
      const m = months.get(monthKey(o.at));
      addOrder(m, o);
      if (!seenMonths.has(m)) { seenMonths.add(m); m.customers += 1; }
      const key = o.office || null;
      if (!offices.has(key)) offices.set(key, { office: key, ...blank() });
      const g = offices.get(key);
      addOrder(g, o);
      if (!seenOffices.has(g)) { seenOffices.add(g); g.customers += 1; }
    }
  }

  const rank = (office) => { const i = OFFICE_ORDER.indexOf(office); return i < 0 ? OFFICE_ORDER.length + (office ? 0 : 1) : i; };
  return {
    period: p,
    totals: finish(totals),
    // Visits are counted over the whole period only (a visit can cross a month's end)
    months: [...months.values()].map(({ visits: _v, ...m }) => finish(m)),
    offices: [...offices.values()].sort((a, b) => rank(a.office) - rank(b.office)).map(({ visits: _v, ...o }) => finish(o)),
  };
};
