// What a confirmed purchase order still owes on its invoice, and how much of it the open invoice
// debts on the order cover (owner 2026-11-30). Order of 100$, paid 30$: 70$ remaining; with no
// debt the gap is 70$, with a 60$ debt it is 10$. Used by the reconciliation check and by the
// new-debt form, so both show the same numbers. All amounts are dollar cents.
const mongoose = require('mongoose');
const Order = require('../../models/order');
const Balance = require('../../models/balance');
const OrderPaymentHistory = require('../../models/orderPaymentHistory');
const ExchangeRate = require('../../models/exchangeRate');

const OPEN_DEBT = ['open', 'overdue'];
const cents = (usd) => Math.round(Number(usd || 0) * 100);
const escape = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function purchaseRemaining({ orderIds, orderNumber } = {}) {
  const filter = { isPayment: true, isCanceled: { $ne: true }, unsureOrder: { $ne: true }, isDeleted: { $ne: true } };
  if (orderIds) filter._id = { $in: orderIds.filter(mongoose.isValidObjectId).map((id) => new mongoose.Types.ObjectId(String(id))) };
  if (orderNumber) filter.orderId = new RegExp(`^${escape(String(orderNumber).trim())}$`, 'i');
  const orders = await Order.find(filter).select('orderId totalInvoice createdAt user').lean();
  if (!orders.length) return [];
  const ids = orders.map((o) => o._id);

  const { ClaimWriteOff, PaymentReturn } = require('../models/documents');
  const LoyaltyPoint = require('../../models/loyaltyPoint');
  const [payments, points, returns, debts, writtenOff, rateDoc] = await Promise.all([
    OrderPaymentHistory.find({ order: { $in: ids }, category: { $ne: 'receivedGoods' } }).select('order currency receivedAmount rate').lean(),
    LoyaltyPoint.aggregate([
      { $match: { orderId: { $in: ids }, kind: { $in: ['redeem', 'restore'] }, arKey: { $regex: '^PUR:' } } },
      { $group: { _id: '$orderId', cents: { $sum: { $cond: [{ $eq: ['$kind', 'redeem'] }, '$points', { $multiply: ['$points', -1] }] } } } },
    ]),
    PaymentReturn.find({ orderId: { $in: ids }, status: 'posted', category: { $ne: 'receivedGoods' } }).select('orderId usd').lean(),
    Balance.find({ order: { $in: ids }, balanceType: 'debt', debtType: 'invoice', status: { $in: OPEN_DEBT } }).select('order amount currency').lean(),
    ClaimWriteOff.find({ status: 'posted', orderId: { $in: ids } }).select('orderId').lean(),
    ExchangeRate.findOne({ fromCurrency: 'usd' }).lean(),
  ]);
  const rate = Number(rateDoc?.rate) || 0;
  const add = (map, key, value) => map.set(String(key), (map.get(String(key)) || 0) + value);

  // Paid on the invoice, as the order page counts it (same rule as the claimsVsSystem check)
  const paid = new Map();
  payments.forEach((p) => {
    const amount = Number(p.receivedAmount || 0);
    add(paid, p.order, cents(p.currency === 'USD' ? amount : Number(p.rate) > 0 ? amount / Number(p.rate) : 0));
  });
  points.forEach((row) => add(paid, row._id, Math.max(row.cents, 0)));
  returns.forEach((r) => add(paid, r.orderId, -(r.usd || 0)));

  const covered = new Map();
  debts.forEach((d) => add(covered, d.order, cents(d.currency === 'USD' ? d.amount : rate > 0 ? Number(d.amount) / rate : 0)));
  const skip = new Set(writtenOff.map((w) => String(w.orderId)));

  return orders.filter((o) => !skip.has(String(o._id))).map((order) => {
    const total = cents(order.totalInvoice);
    const orderPaid = paid.get(String(order._id)) || 0;
    const remaining = Math.max(total - orderPaid, 0);
    const orderDebts = covered.get(String(order._id)) || 0;
    return { orderId: String(order._id), orderNumber: order.orderId, day: order.createdAt, user: order.user, total, paid: orderPaid, remaining, debts: orderDebts, gap: remaining - orderDebts, rate };
  });
}

module.exports = { purchaseRemaining };
