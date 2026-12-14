// Lost packages (owner 2026-12-14). A package is reported lost with details from the order page or
// from a trip (several at once), and marked found again with a statement. Staff only: the report
// goes to the staff activity log, never to the order's own activity (the customer reads that one).
// Nothing is posted to the books; compensating the customer stays a separate accounting step.
const mongoose = require('mongoose');
const Orders = require('../models/order');
const Activities = require('../models/activities');
const ErrorHandler = require('../utils/errorHandler');
const { runInTransaction } = require('../accounting/services/transaction');

const MAX_TEXT = 1000;
const MAX_PACKAGES = 500;

const nameOf = (user) => `${user?.firstName || ''} ${user?.lastName || ''}`.trim();

// [{ orderId, packageId }] → grouped by order, each id checked
function readPackages(body) {
  const list = Array.isArray(body?.packages) ? body.packages : [];
  if (!list.length) throw new ErrorHandler(400, 'اختر طردًا واحدًا على الأقل');
  if (list.length > MAX_PACKAGES) throw new ErrorHandler(400, 'عدد الطرود كبير جدًا');
  const byOrder = new Map();
  for (const item of list) {
    const orderId = String(item?.orderId || '');
    const packageId = String(item?.packageId || '');
    if (!mongoose.isValidObjectId(orderId) || !mongoose.isValidObjectId(packageId)) throw new ErrorHandler(400, 'طرد غير صحيح');
    if (!byOrder.has(orderId)) byOrder.set(orderId, new Set());
    byOrder.get(orderId).add(packageId);
  }
  return byOrder;
}

function readText(value, message) {
  const text = String(value || '').trim();
  if (!text) throw new ErrorHandler(400, message);
  return text.slice(0, MAX_TEXT);
}

// Loads each order and checks every package against `check` before anything is written
async function loadPackages(byOrder, check, session) {
  const found = [];
  for (const [orderId, packageIds] of byOrder) {
    const order = await Orders.findOne({ _id: orderId, isCanceled: { $ne: true } })
      .select('orderId paymentList._id paymentList.mark paymentList.status paymentList.missingDescription paymentList.lostHistory paymentList.deliveredPackages.trackingNumber').session(session).lean();
    if (!order) throw new ErrorHandler(404, 'الطلبية غير موجودة');
    for (const packageId of packageIds) {
      const pkg = (order.paymentList || []).find((p) => String(p._id) === packageId);
      if (!pkg) throw new ErrorHandler(404, `الطرد غير موجود في الطلبية ${order.orderId}`);
      check(pkg, order);
      found.push({ order, pkg });
    }
  }
  return found;
}

async function logActivity(user, rows, label, from, to, session) {
  const byOrder = new Map();
  rows.forEach(({ order, pkg }) => {
    if (!byOrder.has(String(order._id))) byOrder.set(String(order._id), []);
    byOrder.get(String(order._id)).push(pkg.deliveredPackages?.trackingNumber || String(pkg._id));
  });
  await Activities.create([...byOrder].map(([orderId, trackings]) => ({
    user,
    details: { path: '/invoices', status: 'updated', type: 'order', actionId: orderId },
    changedFields: [{ label: `${label}: ${trackings.join(', ')}`, changedFrom: from, changedTo: to }],
  })), { session, ordered: true });
}

const label = (pkg, order) => `${pkg.deliveredPackages?.trackingNumber || 'بدون رقم تتبع'} (${order.orderId})`;

module.exports.reportLost = async (req, res, next) => {
  try {
    const byOrder = readPackages(req.body);
    const details = readText(req.body?.details, 'اكتب تفاصيل فقدان الطرد');
    const source = req.body?.source === 'trip' ? 'trip' : 'order';
    const tripId = source === 'trip' && mongoose.isValidObjectId(req.body?.tripId) ? new mongoose.Types.ObjectId(String(req.body.tripId)) : undefined;
    const result = await runInTransaction(async (session) => {
      const rows = await loadPackages(byOrder, (pkg, order) => {
        if (pkg.status?.received) throw new ErrorHandler(400, `الطرد ${label(pkg, order)} تم تسليمه للعميل`);
        if (pkg.mark === 'missing') throw new ErrorHandler(400, `الطرد ${label(pkg, order)} مُبلّغ عنه كمفقود من قبل`);
      }, session);
      const entry = { details, source, ...(tripId && { tripId }), reportedAt: new Date(), reportedBy: req.user._id, reportedByName: nameOf(req.user) };
      for (const { order, pkg } of rows) {
        const updated = await Orders.updateOne(
          { _id: order._id, paymentList: { $elemMatch: { _id: pkg._id, mark: { $ne: 'missing' }, 'status.received': { $ne: true } } } },
          { $set: { 'paymentList.$.mark': 'missing', 'paymentList.$.missingDescription': details }, $push: { 'paymentList.$.lostHistory': entry } },
          { session },
        );
        if (!updated.matchedCount) throw new ErrorHandler(409, 'تغيرت حالة الطرد؛ أعد تحميل الصفحة');
      }
      await logActivity(req.user, rows, 'طرد مفقود', 'found', `missing — ${details}`, session);
      return { updated: rows.length };
    });
    res.status(200).json(result);
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

module.exports.markFound = async (req, res, next) => {
  try {
    const byOrder = readPackages(req.body);
    const note = readText(req.body?.note, 'اكتب بيان العثور على الطرد');
    const result = await runInTransaction(async (session) => {
      const rows = await loadPackages(byOrder, (pkg, order) => {
        if (pkg.mark !== 'missing') throw new ErrorHandler(400, `الطرد ${label(pkg, order)} غير مُبلّغ عنه كمفقود`);
      }, session);
      const now = new Date();
      const found = { foundAt: now, foundBy: req.user._id, foundByName: nameOf(req.user), foundNote: note };
      for (const { order, pkg } of rows) {
        const match = { _id: order._id, paymentList: { $elemMatch: { _id: pkg._id, mark: 'missing' } } };
        // Marked missing before reports were kept: its report is written now, already closed
        const hasOpenReport = (pkg.lostHistory || []).some((entry) => !entry.foundAt);
        const updated = !hasOpenReport ? await Orders.updateOne(match, {
          $set: { 'paymentList.$.mark': 'found' },
          $unset: { 'paymentList.$.missingDescription': 1 },
          $push: { 'paymentList.$.lostHistory': { details: pkg.missingDescription || '', ...found } },
        }, { session }) : await Orders.updateOne(
          match,
          {
            $set: {
              'paymentList.$[p].mark': 'found',
              'paymentList.$[p].lostHistory.$[open].foundAt': now,
              'paymentList.$[p].lostHistory.$[open].foundBy': req.user._id,
              'paymentList.$[p].lostHistory.$[open].foundByName': nameOf(req.user),
              'paymentList.$[p].lostHistory.$[open].foundNote': note,
            },
            $unset: { 'paymentList.$[p].missingDescription': 1 },
          },
          { session, arrayFilters: [{ 'p._id': pkg._id }, { 'open.foundAt': { $exists: false } }] },
        );
        if (!updated.matchedCount) throw new ErrorHandler(409, 'تغيرت حالة الطرد؛ أعد تحميل الصفحة');
      }
      await logActivity(req.user, rows, 'وُجد الطرد', 'missing', `found — ${note}`, session);
      return { updated: rows.length };
    });
    res.status(200).json(result);
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};
