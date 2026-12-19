// Shipping price notices (owner 2026-12-19). When the office changes an air or sea price on the prices
// page (controllers/pricing.js saveConfig), the customers get ONE notification an hour after the first
// change: every price changed within that hour goes in the same short message, each compared with what
// it was before the first change. A price put back to what it was, or a line hidden from customers,
// says nothing. Tapping the notification opens the shipping prices page of the app.
//
// One pending notice at a time (collection pricenotices): { status: pending | sending | sent | skipped,
// firstAt, dueAt, routes: { <key>: { before: kinds[], after: kinds[], unit, visible } } }.
const mongoose = require('mongoose');

const DELAY_MS = 60 * 60 * 1000;
const URL = '/prices/shipping';
const TAG = 'shipping-prices';
const COUNTRY = { china: 'الصين', uae: 'الإمارات', turkey: 'تركيا', usa: 'أمريكا', uk: 'بريطانيا' };
const METHOD = { air: 'الجوي', sea: 'البحري' };
const UNIT = { kg: 'للكيلو', cbm: 'للمتر المكعب' };

const coll = () => mongoose.connection.db.collection('pricenotices');

// 'china-air' → «الجوي من الصين»
const routeName = (key) => {
  const [country, method] = String(key).split('-');
  return `${METHOD[method] || method} من ${COUNTRY[country] || country}`;
};
const money = (n) => `${Number(Number(n).toFixed(2))}$`;

// A route as the notices compare it: its kinds with a price (a kind without one is not shown to customers)
const snapshot = (route, sectionVisible = true) => ({
  key: route.key,
  unit: route.unit,
  visible: sectionVisible && route.visible !== false,
  kinds: (route.categories || route.kinds || [])
    .filter((c) => Number(c.price) > 0)
    .map((c) => ({ key: c.key, label: c.label || '', price: Number(c.price) })),
});
const samePrices = (a = [], b = []) => JSON.stringify(a.map((k) => [k.key, k.price])) === JSON.stringify(b.map((k) => [k.key, k.price]));

// The routes whose prices differ between two lists of snapshots
function changedRoutes(before, after) {
  const old = new Map(before.map((r) => [r.key, r]));
  return after
    .filter((r) => !samePrices(old.get(r.key)?.kinds, r.kinds))
    .map((r) => ({ key: r.key, unit: r.unit, visible: r.visible, before: old.get(r.key)?.kinds || [], after: r.kinds }));
}

// Each kind that changed: { label, now, was } (was null: a new kind)
const kindChanges = (before, after) => {
  const old = new Map(before.map((k) => [k.key, k]));
  return after
    .filter((k) => !old.has(k.key) || old.get(k.key).price !== k.price)
    .map((k) => ({ label: k.label, now: k.price, was: old.has(k.key) ? old.get(k.key).price : null }));
};
// Down when every price that was there before went down
const direction = (changes) => {
  const compared = changes.filter((c) => c.was != null);
  if (!compared.length) return 'other';
  if (compared.every((c) => c.now < c.was)) return 'down';
  return 'other';
};

// The notification for these route changes ({ key, unit, before, after }), or null when nothing to say
function messageFor(routes) {
  const rows = routes
    .map((r) => ({ ...r, changes: kindChanges(r.before, r.after) }))
    .filter((r) => r.changes.length);
  if (!rows.length) return null;
  const down = rows.every((r) => direction(r.changes) === 'down');

  if (rows.length === 1) {
    const [r] = rows;
    const name = routeName(r.key);
    const title = down ? `انخفض سعر الشحن ${name}` : `تحديث سعر الشحن ${name}`;
    const [only] = r.changes;
    // Only the new price is said, never the old one (owner 2026-12-19)
    if (r.changes.length === 1 && only.was != null) {
      // A line with several kinds says which kind
      const which = r.after.length > 1 ? `، ${only.label}` : '';
      return { title, body: `السعر الجديد${which}: ${money(only.now)} ${UNIT[r.unit] || ''}. اضغط لتشاهد الأسعار.` };
    }
    const parts = r.changes.map((c) => (c.was == null ? `جديد: ${c.label} ${money(c.now)}` : `${c.label} ${money(c.now)}`));
    return { title, body: `${parts.join(' · ')}. الأسعار ${UNIT[r.unit] || ''}، اضغط لتشاهدها.` };
  }

  const title = down ? 'انخفضت أسعار الشحن' : 'تحديث أسعار الشحن';
  if (rows.length === 2) {
    const lines = rows.map((r) => {
      // The main kind (the first one there was before) stands for the line; the rest are on the page
      const main = r.changes.find((c) => c.was != null) || r.changes[0];
      const more = r.changes.length > 1 ? ' وأنواع أخرى' : '';
      return `${routeName(r.key)}: ${money(main.now)} ${UNIT[r.unit] || ''}${more}`;
    });
    return { title, body: `${lines.join('\n')}\nاضغط لتشاهد الأسعار.` };
  }
  const names = rows.map((r) => routeName(r.key));
  return { title, body: `تغيّرت أسعار ${names.slice(0, -1).join('، و')}، و${names[names.length - 1]}. اضغط لتشاهد الأسعار الجديدة.` };
}

// After a save of the prices page: the routes before and after (snapshots). Opens the pending notice
// (due an hour from now) or adds to it, keeping each route's price from before the first change.
async function record(before, after, { now = new Date() } = {}) {
  const changed = changedRoutes(before, after);
  if (!changed.length) return null;
  const pending = await coll().findOne({ status: 'pending' });
  if (!pending) {
    const routes = Object.fromEntries(changed.map((c) => [c.key, { before: c.before, after: c.after, unit: c.unit, visible: c.visible }]));
    await coll().insertOne({ status: 'pending', firstAt: now, dueAt: new Date(now.getTime() + DELAY_MS), routes, updatedAt: now });
    return 'opened';
  }
  const $set = { updatedAt: now };
  for (const c of changed) {
    const had = pending.routes?.[c.key];
    $set[`routes.${c.key}`] = { before: had ? had.before : c.before, after: c.after, unit: c.unit, visible: c.visible };
  }
  await coll().updateOne({ _id: pending._id, status: 'pending' }, { $set });
  return 'added';
}

// Sends the pending notice once its hour has passed. Several servers may tick: only the one that
// takes it sends. Returns null when nothing was due.
async function tick(now = new Date()) {
  const taken = await coll().findOneAndUpdate(
    { status: 'pending', dueAt: { $lte: now } },
    { $set: { status: 'sending', takenAt: now } },
    { returnDocument: 'after' },
  );
  const notice = taken?.value !== undefined ? taken.value : taken;
  if (!notice) return null;
  try {
    const routes = Object.entries(notice.routes || {})
      .map(([key, r]) => ({ key, ...r }))
      .filter((r) => r.visible !== false);
    const message = messageFor(routes);
    if (!message) {
      await coll().updateOne({ _id: notice._id }, { $set: { status: 'skipped', finishedAt: new Date() } });
      return { status: 'skipped' };
    }
    const full = { ...message, url: URL, tag: TAG };
    const result = await require('./push').sendToAll(full, { kind: 'auto' });
    await coll().updateOne({ _id: notice._id }, { $set: { status: 'sent', finishedAt: new Date(), message: full, result } });
    return { status: 'sent', message: full };
  } catch (error) {
    // Back to pending: the next tick tries again
    await coll().updateOne({ _id: notice._id }, { $set: { status: 'pending', error: error.message } });
    throw error;
  }
}

let timer = null;
function startPriceNotices() {
  if (timer) return;
  timer = setInterval(() => tick().catch((error) => console.error('[price notices]', error.message)), 60 * 1000);
  if (timer.unref) timer.unref();
}

module.exports = { record, tick, snapshot, changedRoutes, messageFor, routeName, startPriceNotices, DELAY_MS };
