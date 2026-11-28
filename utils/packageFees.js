// The fees a package carries beside its shipping, on their own (owner 2026-11-28): transport to
// another office (domesticFee, claim SHP:<order>:<package>:DOM) and customs clearance (customsFee,
// claim ...:CUS). Each was already its own claim in the books; what tied them to the delivery was
// the screens: the fee lived in the package data frozen at delivery, and only the delivery
// collected it. Now:
// - updateFees: a fee is added or changed at any time, after delivery too, by anyone who edits
//   orders; nothing else of a delivered package changes. The books follow at once (syncOrder): a fee
//   added to a delivered package is owed and earned that day. A paid fee lowered gives what was paid
//   beyond it back to the wallet (a payment return), in the currency it was paid in.
// - payFee: what is still owed on one fee is paid from the wallet in the fee's currency (a dinar
//   fee from the dinar wallet at today's rate, its dollar value refreshed first as the delivery
//   does), on today or on an earlier day an admin picks.
// - the delivery takes the fees only when asked (payFees, see loadDeliverablePackages).
const mongoose = require('mongoose');
const Orders = require('../models/order');
const ErrorHandler = require('./errorHandler');
const { FEE_FIELDS, normalizeDetails } = require('./packageMeasures');
const { runInTransaction } = require('../accounting/services/transaction');

const SUFFIX = { domesticFee: 'DOM', customsFee: 'CUS' };
const LABEL = { domesticFee: 'رسوم النقل الداخلي', customsFee: 'رسوم التخليص الجمركي' };
const feeKey = (orderId, packageId, field) => `SHP:${orderId}:${packageId}:${SUFFIX[field]}`;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const fail = (message, status = 400) => new ErrorHandler(status, message);

async function todayRate(session) {
  const ExchangeRate = require('../models/exchangeRate');
  const rate = Number((await ExchangeRate.findOne({ fromCurrency: 'usd' }).session(session || null).lean())?.rate) || 0;
  if (!rate) throw fail('لا يوجد سعر دينار في الإعدادات لتسعير الرسوم');
  return rate;
}

async function isLive(session) {
  const settings = await require('../accounting/services/periodLock').lockPeriod(session);
  return !!settings?.liveEnabled;
}

async function loadPackage(orderId, packageId, session) {
  if (!mongoose.isValidObjectId(orderId) || !mongoose.isValidObjectId(packageId)) throw fail('الطرد غير موجود', 404);
  const order = await Orders.findById(orderId).session(session || null);
  if (!order || order.isCanceled || order.isDeleted) throw fail('الطلب غير موجود أو ملغى');
  const pkg = order.paymentList.id(packageId);
  if (!pkg) throw fail('الطرد غير موجود في هذا الطلب', 404);
  return { order, pkg };
}

// Every fee of the order with what is still owed on it (cents of a dollar, from the books)
async function listFees(orderId, { session } = {}) {
  const order = await Orders.findById(orderId).select('orderId paymentList').session(session || null).lean();
  if (!order) throw fail('الطلب غير موجود', 404);
  const rows = [];
  for (const pkg of order.paymentList || []) {
    for (const field of FEE_FIELDS) {
      const fee = pkg.deliveredPackages?.[field];
      if (!(Number(fee?.amount) > 0)) continue;
      rows.push({ packageId: String(pkg._id), trackingNumber: pkg.deliveredPackages?.trackingNumber || '', received: !!pkg.status?.received,
        field, label: LABEL[field], amount: Number(fee.amount), currency: fee.currency || 'USD', usd: Number(fee.usd || 0), key: feeKey(order._id, pkg._id, field) });
    }
  }
  const open = await require('../accounting/services/posting/operations').openBalances(rows.map((r) => r.key), session);
  return { orderId: order.orderId, fees: rows.map(({ key, ...row }) => ({ ...row, openUsd: Math.max(open.get(key) || 0, 0) / 100, creditUsd: Math.max(-(open.get(key) || 0), 0) / 100 })) };
}

// Gives back to the wallet what was paid on these fee claims beyond what they now bill
async function returnCredit(order, keys, fields, req, session) {
  const open = await require('../accounting/services/posting/operations').openBalances(keys, session);
  const credit = keys.reduce((sum, key) => sum + Math.max(-(open.get(key) || 0), 0), 0);
  if (!(credit > 0)) return null;
  // In the currency the fee was paid in: a dinar fee from the dinar wallet, at the rate it was paid
  const Payment = require('../models/orderPaymentHistory');
  const paidLyd = await Payment.exists({ order: order._id, currency: 'LYD', 'list.feeOnly': true, 'list.feeField': { $in: fields } }).session(session);
  const { createPaymentReturn } = require('../accounting/services/posting/paymentReturn');
  const description = `تخفيض ${fields.map((f) => LABEL[f]).join(' و')} بعد دفعها`;
  if (paidLyd) {
    const payments = await Payment.find({ order: order._id, currency: 'LYD', 'list.feeOnly': true, 'list.feeField': { $in: fields } }).select('receivedAmount rate').session(session).lean();
    const lyd = payments.reduce((s, p) => s + Number(p.receivedAmount), 0);
    const usd = payments.reduce((s, p) => s + (Number(p.rate) > 0 ? Number(p.receivedAmount) / Number(p.rate) : 0), 0);
    const rate = usd > 0 ? lyd / usd : 0;
    // Rounded down to the dirham: never more than the credit; a cent left is closed as rounding
    const amount = Math.floor((credit / 100) * rate * 100) / 100;
    if (amount > 0) {
      await createPaymentReturn({ orderId: order._id, category: 'receivedGoods', currency: 'LYD', amount, description }, { session, req });
      return { currency: 'LYD', amount };
    }
  }
  const amount = credit / 100;
  await createPaymentReturn({ orderId: order._id, category: 'receivedGoods', currency: 'USD', amount, description }, { session, req });
  return { currency: 'USD', amount };
}

async function updateFees(req, orderId, packageId, body = {}) {
  return runInTransaction(async (session) => {
    const { order, pkg } = await loadPackage(orderId, packageId, session);
    await require('../accounting/services/periodGuard').assertOpenPeriod(req.user, new Date(), { session });
    const details = pkg.deliveredPackages || {};
    const next = {};
    for (const field of FEE_FIELDS) {
      if (body[field] === undefined) continue;
      const amount = Number(body[field]?.amount || 0);
      if (!Number.isFinite(amount) || amount < 0) throw fail('اكتب قيمة رسم صحيحة');
      next[field] = amount > 0 ? { amount, currency: body[field]?.currency === 'LYD' ? 'LYD' : 'USD' } : undefined;
    }
    const changed = Object.keys(next).filter((field) => {
      const before = details[field];
      const after = next[field];
      return Number(before?.amount || 0) !== Number(after?.amount || 0) || (after && (before?.currency || 'USD') !== after.currency);
    });
    if (!changed.length) return { changed: [] };

    // The dollar value of a dinar fee: today's rate (the delivery or the payment refreshes it again)
    const priced = { ...next };
    const needsRate = changed.some((field) => next[field]?.currency === 'LYD');
    normalizeDetails(priced, { factor: 1, rate: needsRate ? await todayRate(session) : null });
    const set = {};
    const unset = {};
    const lowered = [];
    for (const field of changed) {
      if (priced[field]) set[`paymentList.$.deliveredPackages.${field}`] = priced[field];
      else unset[`paymentList.$.deliveredPackages.${field}`] = 1;
      if (Number(priced[field]?.usd || 0) < Number(details[field]?.usd || 0)) lowered.push(field);
    }
    const describe = (fee) => (fee ? `${fee.amount} ${fee.currency || 'USD'}` : '—');
    await Orders.updateOne({ _id: order._id, 'paymentList._id': pkg._id }, {
      ...(Object.keys(set).length && { $set: set }), ...(Object.keys(unset).length && { $unset: unset }),
      $inc: { accountingMutationVersion: 1 },
      $push: { activity: { country: order.placedAt === 'tripoli' ? 'مكتب طرابلس' : 'مكتب بنغازي', createdAt: new Date(),
        description: changed.map((field) => `${LABEL[field]} للطرد ${details.trackingNumber || ''}: ${describe(details[field])} ← ${describe(priced[field])}`).join('، ') } },
    }, { session });
    await require('../models/activities').create([{ user: req.user, details: { path: '/invoices', status: 'updated', type: 'order', actionId: order._id },
      changedFields: changed.map((field) => ({ label: LABEL[field], value: describe(priced[field]), changedFrom: describe(details[field]), changedTo: describe(priced[field]) })) }], { session });

    let returned = null;
    if (await isLive(session)) {
      await require('../accounting/services/claims/sync').syncOrder(order._id, { session, user: req.user, date: new Date() });
      if (lowered.length) returned = await returnCredit(order, lowered.map((field) => feeKey(order._id, pkg._id, field)), lowered, req, session);
    } else {
      await require('../accounting/services/events').emitAccountingEvent('order', order._id, {}, req.user, { session });
    }
    return { changed, returned };
  });
}

async function payFee(req, orderId, body = {}) {
  const { deliveryMoment, useWalletBalance } = require('./helperApi');
  const field = body.field;
  if (!FEE_FIELDS.includes(field)) throw fail('اختر الرسم المراد دفعه');
  const at = await deliveryMoment(req.user, body.paidAt);
  return runInTransaction(async (session) => {
    const { order, pkg } = await loadPackage(orderId, body.packageId, session);
    // One payment at a time on the order: two at once cannot both pay the same fee
    await Orders.updateOne({ _id: order._id }, { $inc: { accountingMutationVersion: 1 } }, { session });
    if (!(await isLive(session))) throw fail('دفع الرسوم وحدها يحتاج تفعيل الترحيل المحاسبي المباشر');
    await require('../accounting/services/periodGuard').assertOpenPeriod(req.user, at || new Date(), { session });
    const fee = pkg.deliveredPackages?.[field];
    if (!(Number(fee?.amount) > 0)) throw fail('لا يوجد هذا الرسم على الطرد');
    const key = feeKey(order._id, pkg._id, field);
    const { openBalances } = require('../accounting/services/posting/operations');
    const sync = () => require('../accounting/services/claims/sync').syncOrder(order._id, { session, user: req.user, date: at || new Date() });
    await sync();
    let open = (await openBalances([key], session)).get(key) || 0;
    if (open <= 0) throw fail(`${LABEL[field]} مدفوعة بالكامل`);

    let amount;
    let rate = 0;
    let currency = fee.currency === 'LYD' ? 'LYD' : 'USD';
    if (fee.currency === 'LYD' && body.payIn === 'USD') {
      // A dinar fee paid from the dollar wallet at the rate typed: its dollar value becomes what is paid
      const typed = Number(body.rate);
      if (!(typed > 0) || !Number.isFinite(typed)) throw fail('اكتب سعر الصرف للدفع بالدولار');
      const limits = await require('../accounting/services/walletRate').lydRateLimits(at || new Date());
      if (limits && typed < limits.minimum - 1e-9) throw fail(`سعر الصرف أقل من المسموح. سعر المحاسب ${limits.rate}، وأقل سعر ${limits.minimum}.`);
      if (open === Math.round(Number(fee.usd) * 100)) {
        const usd = round2(Number(fee.amount) / typed);
        if (usd !== Number(fee.usd)) {
          await Orders.updateOne({ _id: order._id, 'paymentList._id': pkg._id }, { $set: { [`paymentList.$.deliveredPackages.${field}.usd`]: usd } }, { session });
          await sync();
          open = (await openBalances([key], session)).get(key) || 0;
        }
      }
      amount = open / 100;
      currency = 'USD';
    } else if (fee.currency === 'LYD') {
      rate = await todayRate(session);
      if (open === Math.round(Number(fee.usd) * 100)) {
        // Nothing paid on it yet: the whole dinar amount, its dollar value at today's rate (as the delivery)
        const usd = round2(Number(fee.amount) / rate);
        if (usd !== Number(fee.usd)) {
          await Orders.updateOne({ _id: order._id, 'paymentList._id': pkg._id }, { $set: { [`paymentList.$.deliveredPackages.${field}.usd`]: usd } }, { session });
          await sync();
          open = (await openBalances([key], session)).get(key) || 0;
        }
        amount = Number(fee.amount);
      } else {
        amount = round2((open / 100) * rate);
      }
    } else {
      amount = open / 100;
    }
    const payer = at ? { ...req, user: req.user, deliveryAt: at } : req;
    await useWalletBalance(payer, null, null, order.user, { id: String(pkg._id), orderId: order.orderId, trackingNumber: pkg.deliveredPackages?.trackingNumber || '', feeOnly: true, feeField: field },
      amount, currency, rate, false, session);
    await Orders.updateOne({ _id: order._id }, { $push: { activity: { country: order.placedAt === 'tripoli' ? 'مكتب طرابلس' : 'مكتب بنغازي', createdAt: at || new Date(),
      description: `دفع ${LABEL[field]} للطرد ${pkg.deliveredPackages?.trackingNumber || ''}: ${amount} ${currency} من المحفظة` } } }, { session });
    return { field, amount, currency };
  });
}

// Every package of an open order that carries a fee, for X-Tracking > رسوم الطرود (owner
// 2026-11-28): what is owed on each fee from the books, the delivered-but-unpaid ones first.
// status: unpaid | partial | paid | unposted (no claim in the books yet: accounting not live)
async function feesBoard() {
  const withFee = FEE_FIELDS.map((field) => ({ [`paymentList.deliveredPackages.${field}.amount`]: { $gt: 0 } }));
  const orders = await Orders.find({ isCanceled: { $ne: true }, isDeleted: { $ne: true }, unsureOrder: { $ne: true }, $or: withFee })
    .select('orderId user placedAt createdAt paymentList._id paymentList.status.received paymentList.shippingRecognitionFrom paymentList.deliveredPackages.trackingNumber '
      + FEE_FIELDS.map((field) => `paymentList.deliveredPackages.${field}`).join(' '))
    .lean();
  const rows = [];
  for (const order of orders) {
    for (const pkg of order.paymentList || []) {
      for (const field of FEE_FIELDS) {
        const fee = pkg.deliveredPackages?.[field];
        if (!(Number(fee?.amount) > 0)) continue;
        rows.push({
          key: feeKey(order._id, pkg._id, field), orderMongoId: String(order._id), orderId: order.orderId, customer: order.user ? String(order.user) : null,
          office: order.placedAt || '', orderDate: order.createdAt, packageId: String(pkg._id), trackingNumber: pkg.deliveredPackages?.trackingNumber || '',
          received: !!pkg.status?.received, deliveredAt: pkg.status?.received ? pkg.shippingRecognitionFrom || null : null,
          field, label: LABEL[field], amount: Number(fee.amount), currency: fee.currency === 'USD' ? 'USD' : 'LYD', usd: Number(fee.usd || 0),
        });
      }
    }
  }
  const open = await require('../accounting/services/posting/operations').openBalances(rows.map((r) => r.key));
  const User = require('../models/user');
  const users = new Map((await User.find({ _id: { $in: [...new Set(rows.map((r) => r.customer).filter(Boolean))] } }).select('customerId firstName lastName').lean())
    .map((u) => [String(u._id), { customerId: u.customerId || '', name: `${u.firstName || ''} ${u.lastName || ''}`.trim() }]));
  const ORDER = { unpaid: 0, partial: 1, unposted: 2, paid: 3 };
  const result = rows.map(({ key, customer, ...row }) => {
    const billed = Math.round(row.usd * 100);
    const owed = open.has(key) ? Math.max(open.get(key), 0) : null;
    const status = owed === null ? 'unposted' : owed <= 0 ? 'paid' : owed >= billed ? 'unpaid' : 'partial';
    // The part still owed, in the fee's own currency
    const openAmount = owed === null ? row.amount : billed > 0 ? round2(row.amount * Math.min(owed / billed, 1)) : 0;
    return { ...row, customer: users.get(customer) || null, status, openUsd: owed === null ? row.usd : owed / 100, openAmount };
  });
  // Handed over and not paid yet first: the package left and the money did not come
  const urgent = (r) => (r.received && r.status !== 'paid' ? 0 : 1);
  result.sort((a, b) => urgent(a) - urgent(b)
    || ORDER[a.status] - ORDER[b.status]
    || new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());
  const sum = (status, currency) => round2(result.filter((r) => status.includes(r.status) && r.currency === currency).reduce((s, r) => s + r.openAmount, 0));
  return {
    rows: result,
    totals: { owedLyd: sum(['unpaid', 'partial', 'unposted'], 'LYD'), owedUsd: sum(['unpaid', 'partial', 'unposted'], 'USD'),
      deliveredUnpaid: result.filter((r) => r.received && r.status !== 'paid').length },
  };
}

module.exports = { listFees, updateFees, payFee, feeKey, feesBoard };
