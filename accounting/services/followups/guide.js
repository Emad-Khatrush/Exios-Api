// What the employee should know about this customer before calling (owner 2026-12-15): short facts
// read from their orders, rating and points, each with what to do about it. Never a suggestion to move
// from air to sea (owner: not wanted).
const { DAY_MS } = require('../customerAnalytics/util');

const SLOW_DAYS = 30;
const MIN_POINTS = 100;

// The last order with a package handed to the customer: days from the order to the last hand-over
function lastDeliveryDays(c) {
  for (let i = c.orders.length - 1; i >= 0; i -= 1) {
    const o = c.orders[i];
    const handed = o.packages.map((p) => p.deliveredAt).filter(Boolean);
    if (handed.length) return Math.floor((Math.max(...handed.map((d) => d.getTime())) - o.at.getTime()) / DAY_MS);
  }
  return null;
}

function factsFor(c, { rating } = {}) {
  const facts = [];
  if (rating && rating.value != null) {
    facts.push(rating.comment
      ? `قيّمنا بـ ${rating.value} وكتب: «${rating.comment}». ابدأ من هنا.`
      : `قيّمنا بـ ${rating.value} ولم يكتب السبب: اسأله عنه وابدأ من هنا.`);
  }
  const days = lastDeliveryDays(c);
  if (days !== null && days > SLOW_DAYS) facts.push(`آخر شحنة وصلته بعد ${days} يوماً، أطول من المعتاد: ابدأ بالاعتذار عن التأخير.`);
  if (c.orders.length && !c.orders.some((o) => o.kind === 'purchase')) facts.push('لم يستعمل خدمة الشراء: اعرضها عليه.');
  const points = Math.round((c.loyalty?.earned || 0) - (c.loyalty?.redeemed || 0));
  if (points >= MIN_POINTS) facts.push(`عنده ${points} نقطة لم يستعملها: ذكّره بها.`);
  return facts;
}

module.exports = { factsFor, lastDeliveryDays };
