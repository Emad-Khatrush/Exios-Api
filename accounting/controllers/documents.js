const mongoose = require('mongoose');
const { JournalEntry, Account, MigrationRun } = require('../models');
const docs = require('../models/documents');
const User = require('../../models/user');
require('../models/Employee');
const Order = require('../../models/order');
const Inventory = require('../../models/inventory');
const { handle, badRequest, notFound, isObjectId, pick } = require('./util');
const { runInTransaction } = require('../services/transaction');
const { logAudit } = require('../services/audit');
const { getConfig } = require('../services/config');
const { resolveAccount } = require('../services/roles');
const { getBalance } = require('../services/carrying');
const { cancelDocument, CANCELABLE_MODELS } = require('../services/cancel');
const payables = require('../services/posting/payables');
const treasury = require('../services/posting/treasury');
const schedules = require('../services/posting/schedules');
const people = require('../services/posting/people');
const bank = require('../services/posting/bank');

const oid = (value) => new mongoose.Types.ObjectId(String(value));
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const inTx = (fn) => runInTransaction(fn);

function listQuery(req, extra = {}) {
  const query = { ...extra };
  // Cancelled documents are hidden unless asked for ('all' or 'canceled'), spec 19.9
  if (req.query.status === 'all') { /* every status */ } else if (req.query.status) query.status = req.query.status;
  else query.status = { $ne: 'canceled' };
  if (req.query.from || req.query.to) {
    query.day = {};
    if (req.query.from) query.day.$gte = req.query.from;
    if (req.query.to) query.day.$lte = req.query.to;
  }
  return query;
}

const page = (req) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const current = Math.max(Number(req.query.page) || 1, 1);
  return { limit, skip: (current - 1) * limit, page: current };
};

async function paged(Model, query, req, populate = []) {
  const { limit, skip, page: current } = page(req);
  let find = Model.find(query).sort({ day: -1, createdAt: -1 }).skip(skip).limit(limit);
  populate.forEach((p) => { find = find.populate(p); });
  const [results, total] = await Promise.all([find.lean(), Model.countDocuments(query)]);
  return { results, total, page: current, limit };
}

// ---- Vendors ----

// Owed per vendor: credit - debit on payable lines with its vendorId
async function vendorBalances(vendorIds) {
  const rows = await JournalEntry.aggregate([
    { $match: { 'lines.vendorId': { $in: vendorIds } } },
    { $unwind: '$lines' },
    { $match: { 'lines.vendorId': { $in: vendorIds }, 'lines.apKey': { $exists: true } } },
    { $group: { _id: '$lines.vendorId', owed: { $sum: { $subtract: ['$lines.credit', '$lines.debit'] } } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.owed]));
}

module.exports.listVendors = handle(async (req, res) => {
  const query = {};
  if (req.query.search) query.name = new RegExp(escapeRegex(req.query.search), 'i');
  if (req.query.active === 'true') query.isActive = true;
  const vendors = await docs.Vendor.find(query).sort({ name: 1 }).populate('linkedCustomer', 'firstName lastName customerId').lean();
  const balances = await vendorBalances(vendors.map((v) => v._id));
  res.json({ results: vendors.map((v) => ({ ...v, owed: balances.get(String(v._id)) || 0 })) });
});

module.exports.createVendor = handle(async (req, res) => {
  const body = pick(req.body, ['name', 'type', 'phone', 'country', 'defaultCurrency', 'note']);
  if (!String(body.name || '').trim()) throw badRequest('اسم المورد مطلوب');
  const vendor = await inTx(async (session) => {
    const linked = await require('../services/vendorCustomerLink').linkFromInput(req.body, session);
    if (linked) body.linkedCustomer = linked;
    const [created] = await docs.Vendor.create([body], { session });
    await logAudit({ req, action: 'vendor.create', model: 'AccountingVendor', docId: created._id, after: created }, session);
    return created;
  });
  res.status(201).json(vendor);
});

module.exports.updateVendor = handle(async (req, res) => {
  const vendor = await inTx(async (session) => {
    const vendor = await docs.Vendor.findOneAndUpdate({ _id: req.params.id }, { $inc: { costPostingVersion: 1 } }, { new: true, session });
    if (!vendor) throw notFound('المورد غير موجود');
    const before = vendor.toObject();
    const body = pick(req.body, ['name', 'type', 'phone', 'country', 'defaultCurrency', 'note']);
    const linked = await require('../services/vendorCustomerLink').linkFromInput(req.body, session);
    if (linked !== undefined) body.linkedCustomer = linked;
    Object.assign(vendor, body);
    await vendor.save({ session });
    await logAudit({ req, action: 'vendor.update', model: 'AccountingVendor', docId: vendor._id, before, after: vendor }, session);
    return vendor;
  });
  res.json(vendor);
});

module.exports.lookupCustomerCode = handle(async (req, res) => {
  res.json({ customer: await require('../services/vendorCustomerLink').customerByCode(req.query.code) });
});

module.exports.setVendorActive = (isActive) => handle(async (req, res) => {
  const vendor = await docs.Vendor.findById(req.params.id);
  if (!vendor) throw notFound('المورد غير موجود');
  if (!isActive) {
    const owed = (await vendorBalances([vendor._id])).get(String(vendor._id)) || 0;
    if (owed !== 0) throw badRequest(`رصيد المورد ليس صفراً (${owed / 100}$)`);
  }
  vendor.isActive = isActive;
  await inTx(async (session) => {
    await vendor.save({ session });
    await logAudit({ req, action: isActive ? 'vendor.unarchive' : 'vendor.archive', model: 'AccountingVendor', docId: vendor._id }, session);
  });
  res.json(vendor);
});

module.exports.deleteVendor = handle(async (req, res) => {
  const vendor = await docs.Vendor.findById(req.params.id);
  if (!vendor) throw notFound('المورد غير موجود');
  if (vendor.seedKey) throw badRequest('مورد النظام لا يُحذف');
  const used = await Promise.all([
    docs.SupplierBill.exists({ vendorId: vendor._id }), docs.SupplierPayment.exists({ vendorId: vendor._id }), docs.Netting.exists({ vendorId: vendor._id }),
  ]);
  if (used.some(Boolean)) return res.status(400).json({ success: false, message: 'لا يمكن الحذف - للمورد فواتير أو دفعات. أرشفه بدلاً من ذلك.', canArchive: true });
  await inTx(async (session) => {
    await docs.Vendor.deleteOne({ _id: vendor._id }, { session });
    await logAudit({ req, action: 'vendor.delete', model: 'AccountingVendor', docId: vendor._id, before: vendor }, session);
  });
  res.json({ success: true });
});

// Every payable movement of the vendor with a running balance (owed to the vendor)
module.exports.vendorStatement = handle(async (req, res) => {
  const vendor = await docs.Vendor.findById(req.params.id).lean();
  if (!vendor) throw notFound('المورد غير موجود');
  const rows = await JournalEntry.aggregate([
    { $match: { 'lines.vendorId': vendor._id } },
    { $sort: { day: 1, createdAt: 1, _id: 1 } },
    { $unwind: '$lines' },
    { $match: { 'lines.vendorId': vendor._id, 'lines.apKey': { $exists: true } } },
    { $project: { number: 1, day: 1, description: 1, eventType: 1, status: 1, reversalOf: 1, source: 1, line: '$lines' } },
  ]);
  let owed = 0;
  const showCanceled = req.query.showCanceled === 'true';
  const visibleRows = showCanceled ? rows : rows.filter(row => row.status !== 'reversed' && !row.reversalOf);
  const movements = visibleRows.map((row) => {
    owed += row.line.credit - row.line.debit;
    return { ...row, owed };
  });
  const openBills = await openBillsFor(vendor._id);
  const currencyReport = await require('../services/vendorCurrencyReport').build(vendor._id, openBills, { showCanceled, ledgerRows: visibleRows });
  res.json({ vendor, movements: movements.reverse(), owed: rows.reduce((sum, row) => sum + row.line.credit - row.line.debit, 0), openBills,
    advance: -(await payables.apBalance(payables.advanceKey(vendor._id))), currencyReport, showCanceled });
});

async function openBillsFor(vendorId) {
  const bills = await docs.SupplierBill.find({ vendorId, status: 'posted', isCreditNote: { $ne: true } }).sort({ day: 1 }).lean();
  const result = [];
  const opens = new Map();
  for (const bill of bills) opens.set(String(bill._id), await payables.apBalance(payables.billKey(bill._id)));
  // What is left in the bill's own currency, by what was really paid in it (not the dollar cents read back)
  const native = await require('../services/billNativeOpen').nativeOpenMap(bills, opens);
  for (const bill of bills) {
    const open = opens.get(String(bill._id));
    if (open !== 0) result.push({ _id: bill._id, number: bill.number, day: bill.day, currency: bill.currency, total: bill.total, totalUsd: bill.totalUsd, open, openNative: native.get(String(bill._id)), vendorRef: bill.vendorRef,
      reminder: bill.reminder?.active && bill.reminder.note ? bill.reminder.note : undefined,
      orderOnly: !!bill.lines.length && bill.lines.every(line => line.target === 'order' && line.orderId),
      orderIds: [...new Set(bill.lines.filter(line => line.orderId).map(line => String(line.orderId)))] });
  }
  return result;
}

module.exports.vendorOpenBills = handle(async (req, res) => {
  if (!isObjectId(req.params.id)) throw badRequest('المورد غير صالح');
  let results = await openBillsFor(oid(req.params.id));
  if (req.query.batchTrial === 'true') {
    results = results.filter(row => row.orderOnly && row.open > 0);
    const orders = await require('../../models/order').find({ _id: { $in: results.flatMap(row => row.orderIds) } })
      .select('orderId customerInfo.fullName').lean();
    const names = new Map(orders.map(order => [String(order._id), { _id: order._id, number: order.orderId, customer: order.customerInfo?.fullName }]));
    results = results.map(row => ({ ...row, orders: row.orderIds.map(id => names.get(id)).filter(Boolean) }));
  }
  res.json({ results, advance: -(await payables.apBalance(payables.advanceKey(req.params.id))),
    advanceSources: await require('../services/vendorAdvanceSources').available(oid(req.params.id)) });
});

// ---- Bills ----

// What is still owed on each bill, in USD cents (its payable lines, keyed BILL:<id>)
async function billsOpen(billIds) {
  if (!billIds.length) return new Map();
  const keys = billIds.map((id) => payables.billKey(id));
  const rows = await JournalEntry.aggregate([
    { $match: { 'lines.apKey': { $in: keys } } }, { $unwind: '$lines' },
    { $match: { 'lines.apKey': { $in: keys } } },
    { $group: { _id: '$lines.apKey', open: { $sum: { $subtract: ['$lines.credit', '$lines.debit'] } } } },
  ]);
  return new Map(rows.map((row) => [row._id.slice('BILL:'.length), row.open]));
}

// A reminder on a bill, any time (also after posting): no entry, nothing in the books changes. An
// empty note removes it; switched off it is kept (owner's request 2026-11-10)
module.exports.setBillReminder = handle(async (req, res) => {
  if (!isObjectId(req.params.id)) throw badRequest('الفاتورة غير صالحة');
  const note = String(req.body?.note || '').trim().slice(0, 2000);
  const before = await docs.SupplierBill.findById(req.params.id).select('reminder').lean();
  if (!before) throw notFound('الفاتورة غير موجودة');
  const update = note
    ? { $set: { reminder: { note, active: req.body?.active !== false, updatedAt: new Date(), updatedBy: req.user?._id } } }
    : { $unset: { reminder: 1 } };
  const bill = await docs.SupplierBill.findByIdAndUpdate(req.params.id, update, { new: true }).select('reminder').lean();
  await require('../services/audit').logAudit({ req, action: 'bill.reminder', model: 'AccountingSupplierBill', docId: bill._id, before: before.reminder, after: bill.reminder });
  res.json(bill);
});

// A cent or two left by rounding counts as paid
const paymentStatusOf = (bill, open) => (open <= 2 ? 'paid' : open >= (bill.totalUsd || 0) - 2 ? 'unpaid' : 'partial');

module.exports.listBills = handle(async (req, res) => {
  const query = listQuery(req);
  if (isObjectId(req.query.vendorId)) query.vendorId = req.query.vendorId;
  if (isObjectId(req.query.tripId)) query['lines.tripId'] = oid(req.query.tripId);
  if (isObjectId(req.query.orderId)) query['lines.orderId'] = oid(req.query.orderId);
  if (req.query.quick === 'true') query.isQuickExpense = true;
  if (req.query.search) {
    const pattern = new RegExp(escapeRegex(req.query.search), 'i');
    query.$or = [{ number: pattern }, { vendorRef: pattern }, { 'lines.description': pattern }, { 'reminder.note': pattern }];
  }
  if (isObjectId(req.query.expenseTypeId)) query.expenseTypeId = oid(req.query.expenseTypeId);
  if (req.query.office) query.office = req.query.office;
  if (req.query.target) query['lines.target'] = req.query.target;
  // Bills with a reminder still needed (active) or one switched off (inactive)
  if (req.query.reminder === 'active') Object.assign(query, { 'reminder.active': true, 'reminder.note': { $nin: ['', null] } });
  if (req.query.reminder === 'inactive') Object.assign(query, { 'reminder.active': { $ne: true }, 'reminder.note': { $nin: ['', null] } });
  // Paid, partly paid or unpaid (owner's request 2026-10-04): what is still owed on each posted bill
  if (['paid', 'partial', 'unpaid'].includes(req.query.payment)) {
    const posted = await docs.SupplierBill.find({ ...query, status: 'posted', isCreditNote: { $ne: true } }).select('_id totalUsd').lean();
    const open = await billsOpen(posted.map((b) => b._id));
    query._id = { $in: posted.filter((b) => paymentStatusOf(b, open.get(String(b._id)) || 0) === req.query.payment).map((b) => b._id) };
  }
  const result = await paged(docs.SupplierBill, query, req, [{ path: 'vendorId', select: 'name type' }]);
  const open = await billsOpen(result.results.filter((b) => b.status === 'posted' && !b.isCreditNote).map((b) => b._id));
  result.results.forEach((bill) => {
    if (bill.status !== 'posted' || bill.isCreditNote) return;
    bill.open = open.get(String(bill._id)) || 0;
    bill.paymentStatus = paymentStatusOf(bill, bill.open);
  });
  // The order number and trip name of each line, so the list says what the cost is for
  const lines = result.results.flatMap((bill) => bill.lines || []);
  const [trips, orders] = await Promise.all([
    Inventory.find({ _id: { $in: lines.map((l) => l.tripId).filter(Boolean) } }).select('voyage').lean(),
    Order.find({ _id: { $in: lines.map((l) => l.orderId).filter(Boolean) } }).select('orderId').setOptions({ withDeleted: true }).lean(),
  ]);
  const names = new Map([...trips.map((t) => [String(t._id), t.voyage]), ...orders.map((o) => [String(o._id), o.orderId])]);
  result.results.forEach((bill) => {
    bill.refs = [...new Set((bill.lines || []).map((l) => names.get(String(l.orderId || l.tripId || ''))).filter(Boolean))];
  });
  res.json(result);
});

module.exports.getBill = handle(async (req, res) => {
  const bill = await docs.SupplierBill.findById(req.params.id).populate('vendorId', 'name type').populate('createdBy', 'firstName lastName').lean();
  if (!bill) throw notFound('الفاتورة غير موجودة');
  const [payments, creditNotes, entries] = await Promise.all([
    // entryId: the bill page links each payment to its entry (owner 2026-11-28); its receipts beside it
    docs.SupplierPayment.find({ 'allocations.billId': bill._id }).select('number day status allocations amount currency entryId attachments fromAdvance advancePaymentId advanceAmount advanceUsd').lean(),
    docs.SupplierBill.find({ originalBillId: bill._id }).select('number day status totalUsd').lean(),
    JournalEntry.find({ 'source.model': 'AccountingSupplierBill', 'source.id': bill._id }).select('number day status reversalOf').lean(),
  ]);
  const open = bill.status === 'posted' && !bill.isCreditNote ? await payables.apBalance(payables.billKey(bill._id)) : null;
  const tripIds = bill.lines.map((line) => line.tripId).filter(Boolean);
  const orderIds = bill.lines.map((line) => line.orderId).filter(Boolean);
  const [trips, orders] = await Promise.all([
    Inventory.find({ _id: { $in: tripIds } }).select('voyage shippingType inventoryPlace status').lean(),
    Order.find({ _id: { $in: orderIds } }).select('orderId customerInfo.fullName isDeleted').setOptions({ withDeleted: true }).lean(),
  ]);
  const { settings } = await getConfig();
  const editLock = bill.status !== 'posted' ? '' : settings?.lockDate && bill.day <= settings.lockDate ? `الفترة مقفلة حتى ${settings.lockDate}`
    : settings?.migrationGuardDay && bill.day <= settings.migrationGuardDay ? 'الفاتورة ضمن فترة الترحيل قيد المراجعة' : '';
  // A historical payment marked unpaid by mistake can be put back from the edit screen
  const restorableHistoricalPayment = await require('../services/billFinancialEdit').restorableHistoricalPayment(bill);
  // In the bill's own currency (owner 2026-11-28): what is left and what was paid (1,500 ¥ of 1,600,
  // 100 left), and what each payment paid on this bill, as the payment page counts them
  const native = require('../services/billNativeOpen');
  const openNative = open !== null && bill.currency !== 'USD' && bill.totalUsd > 0
    ? (await native.nativeOpenMap([bill], new Map([[String(bill._id), open]]))).get(String(bill._id)) : null;
  const { currencies } = await getConfig();
  const decimals = currencies.get(bill.currency)?.decimals ?? 2;
  for (const payment of payments) {
    const shares = (payment.allocations || []).filter((a) => String(a.billId) === String(bill._id));
    const values = shares.map((a) => native.paidNative(payment, a, bill, decimals));
    payment.shareNative = bill.currency !== 'USD' && values.length && values.every((v) => v !== null) ? values.reduce((s, v) => s + v, 0) : null;
  }
  res.json({ bill, payments, creditNotes, entries, open, openNative, paidNative: openNative === null || openNative === undefined ? null : Math.round((Number(bill.total) - openNative) * 100) / 100,
    paymentStatus: open === null ? null : paymentStatusOf(bill, open), trips, orders, editLock, restorableHistoricalPayment });
});

module.exports.createBill = handle(async (req, res) => {
  const bill = await inTx((session) => payables.createBill(req.body, { session, req, asDraft: !!req.body.asDraft }));
  res.status(201).json(bill);
});

module.exports.updateDraftBill = handle(async (req, res) => {
  res.json(await inTx((session) => payables.updateDraftBill(req.params.id, req.body, { session, req })));
});

module.exports.postDraftBill = handle(async (req, res) => {
  res.json(await inTx((session) => payables.postDraftBill(req.params.id, { session, req })));
});

module.exports.deleteDraftBill = handle(async (req, res) => {
  await inTx((session) => payables.deleteDraftBill(req.params.id, { session, req }));
  res.json({ success: true });
});

// ---- Simple documents: list + create ----

const LISTS = {
  payments: { Model: docs.SupplierPayment, populate: [{ path: 'vendorId', select: 'name' }, { path: 'fromAccountId', select: 'code name currency' }] },
  'customer-refunds': { Model: docs.CustomerRefund, populate: [{ path: 'partnerId', select: 'firstName lastName customerId' }, { path: 'orderId', select: 'orderId' }, { path: 'accountId', select: 'code name currency' }] },
  'yuan-purchases': { Model: docs.YuanPurchase, populate: [{ path: 'vendorId', select: 'name' }, { path: 'fromAccountId', select: 'code name currency' }, { path: 'toAccountId', select: 'code name' }] },
  'write-offs': { Model: docs.ClaimWriteOff, populate: [{ path: 'partnerId', select: 'firstName lastName customerId' }, { path: 'orderId', select: 'orderId' }] },
  'vendor-services': { Model: docs.SupplierService, populate: [{ path: 'vendorId', select: 'name' }, { path: 'fromAccountId', select: 'code name currency' }, { path: 'revenueAccountId', select: 'code name' }] },
  receipts: { Model: docs.SupplierReceipt, populate: [{ path: 'vendorId', select: 'name' }, { path: 'toAccountId', select: 'code name currency' }, { path: 'allocations.billId', select: 'number' }] },
  transfers: { Model: docs.TreasuryTransfer, populate: [{ path: 'fromAccountId', select: 'code name currency' }, { path: 'toAccountId', select: 'code name currency' }, { path: 'feesFromAccountId', select: 'code name currency' }, { path: 'employeeId', select: 'firstName lastName' }] },
  'cash-counts': { Model: docs.CashCount, populate: [{ path: 'accountId', select: 'code name currency' }] },
  salaries: { Model: docs.SalaryPayment, populate: [{ path: 'employeeId', select: 'firstName lastName' }, { path: 'paidFromAccountId', select: 'code name currency' }] },
  equity: { Model: docs.EquityTransaction, populate: [{ path: 'accountId', select: 'code name currency' }] },
  nettings: { Model: docs.Netting, populate: [{ path: 'vendorId', select: 'name' }, { path: 'customerId', select: 'firstName lastName customerId' }, { path: 'billId', select: 'number' }] },
};

module.exports.listDocuments = (kind) => handle(async (req, res) => {
  const { Model, populate } = LISTS[kind];
  const extra = {};
  // The page asking whether its request was saved, after an answer that never arrived (a timeout)
  if (req.query.idempotencyKey) extra.idempotencyKey = String(req.query.idempotencyKey);
  if (isObjectId(req.query.vendorId)) extra.vendorId = req.query.vendorId;
  if (isObjectId(req.query.employeeId)) extra.employeeId = req.query.employeeId;
  if (isObjectId(req.query.accountId)) extra.$or = [{ accountId: oid(req.query.accountId) }, { fromAccountId: oid(req.query.accountId) }, { toAccountId: oid(req.query.accountId) }];
  if (kind === 'transfers' && extra.$or) extra.$or.push({ feesFromAccountId: oid(req.query.accountId) });
  // The document number or its note
  if (req.query.search) {
    const pattern = new RegExp(escapeRegex(String(req.query.search)), 'i');
    extra.$and = [{ $or: [{ number: pattern }, { note: pattern }] }];
  }
  if (req.query.type) extra.type = req.query.type;
  res.json(await paged(Model, listQuery(req, extra), req, populate));
});

const CREATORS = {
  // A payment typed by hand from a bank: tied to its statement line when the statement already holds it
  payments: require('../services/posting/statementTwins').guarded(payables.createPayment,
    input => input.fromAdvance || !input.fromAccountId ? null : { accountId: input.fromAccountId, amount: -Number(input.amount) }),
  receipts: payables.createReceipt,
  // A service for a supplier (owner 2026-12-02): what it paid out is tied to its statement line like a payment
  'vendor-services': require('../services/posting/statementTwins').guarded(require('../services/posting/vendorServices').createService,
    input => (input.fromAccountId && Number(input.amount) > 0 ? { accountId: input.fromAccountId, amount: -Number(input.amount) } : null)),
  'customer-refunds': (input, context) => require('../services/posting/customerRefund').createCustomerRefund(input, context),
  'yuan-purchases': (input, context) => require('../services/posting/alipay').createYuanPurchase(input, context),
  'write-offs': (input, context) => require('../services/posting/writeOff').createWriteOff(input, context),
  transfers: treasury.createTransfer,
  'cash-counts': treasury.createCashCount,
  salaries: people.createSalary,
  equity: people.createEquity,
  nettings: people.createNetting,
};

module.exports.createDocument = (kind) => handle(async (req, res) => {
  const doc = await inTx((session) => CREATORS[kind](req.body, { session, req }));
  res.status(201).json(doc);
});

// ---- Cancel & attachments (any document) ----

module.exports.cancel = handle(async (req, res) => {
  const { model, id } = req.params;
  if (!CANCELABLE_MODELS.includes(model)) throw badRequest('نوع مستند غير معروف');
  const doc = await inTx((session) => cancelDocument(model, id, { session, req, reason: req.body?.reason, confirmNegative: !!req.body?.confirm }));
  res.json(doc);
});

// One attachment taken off a document (owner 2026-11-28: a wrong receipt on a supplier payment).
// Found by its filename (a uuid), or its link for older files. Only while the document is not
// canceled, by whoever may manage that kind of document (the route's permission). The file itself
// stays in storage; the audit log keeps its link.
module.exports.removeAttachment = handle(async (req, res) => {
  const { model, id } = req.params;
  if (!CANCELABLE_MODELS.includes(model)) throw badRequest('نوع مستند غير معروف');
  const filename = String(req.body?.filename || '').trim();
  const path = String(req.body?.path || '').trim();
  if (!filename && !path) throw badRequest('اختر الملف المراد حذفه');
  const Model = mongoose.model(model);
  const doc = await Model.findById(id).lean();
  if (!doc) throw notFound('المستند غير موجود');
  if (doc.status === 'canceled') throw badRequest('المستند ملغى؛ مرفقاته تبقى كما هي');
  const file = (doc.attachments || []).find((f) => (filename && f.filename === filename) || (!filename && path && f.path === path));
  if (!file) throw notFound('الملف غير موجود على هذا المستند');
  await inTx(async (session) => {
    await Model.updateOne({ _id: doc._id }, { $pull: { attachments: file.filename ? { filename: file.filename } : { path: file.path } } }, { session });
    await logAudit({ req, action: 'document.detach', model, docId: doc._id, before: { file } }, session);
  });
  const attachments = (doc.attachments || []).filter((f) => f !== file);
  res.json({ attachments });
});

module.exports.addAttachments = handle(async (req, res) => {
  const { model, id } = req.params;
  if (!CANCELABLE_MODELS.includes(model)) throw badRequest('نوع مستند غير معروف');
  const Model = mongoose.model(model);
  const doc = await Model.findById(id);
  if (!doc) throw notFound('المستند غير موجود');
  if (!(req.files || []).length) throw badRequest('لا توجد ملفات');
  const files = await require('../services/storedFiles').storeFiles(req.files);
  await inTx(async (session) => {
    await Model.updateOne({ _id: doc._id }, { $push: { attachments: { $each: files } } }, { session });
    await logAudit({ req, action: 'document.attach', model, docId: doc._id, after: { files: files.map((f) => f.filename) } }, session);
  });
  res.json({ attachments: [...(doc.attachments || []), ...files] });
});

// ---- Fixed assets & prepaid ----

module.exports.listAssets = handle(async (req, res) => {
  const assets = await docs.FixedAsset.find(req.query.status ? { status: req.query.status } : {}).sort({ purchaseDay: -1 }).populate('accountId', 'code name').lean();
  res.json({
    results: assets.map((asset) => {
      const accumulated = asset.depreciationPosted.reduce((sum, item) => sum + item.amount, 0);
      return { ...asset, accumulated, bookValue: asset.cost - accumulated };
    }),
  });
});

module.exports.runDepreciation = handle(async (req, res) => {
  res.json(await inTx((session) => schedules.runDepreciation({ upToMonth: req.body?.upToMonth, session, user: req.user })));
});

module.exports.disposeAsset = handle(async (req, res) => {
  res.json(await inTx((session) => schedules.disposeAsset(req.params.id, req.body, { session, req })));
});

module.exports.listPrepaid = handle(async (req, res) => {
  const items = await docs.PrepaidExpense.find(req.query.status ? { status: req.query.status } : {}).sort({ startMonth: -1 }).populate('expenseAccountId', 'code name').lean();
  res.json({
    results: items.map((item) => {
      const amortized = item.amortizationPosted.reduce((sum, row) => sum + row.amount, 0);
      return { ...item, amortized, remaining: item.total - amortized };
    }),
  });
});

module.exports.runAmortization = handle(async (req, res) => {
  res.json(await inTx((session) => schedules.runPrepaidAmortization({ upToMonth: req.body?.upToMonth, session, user: req.user })));
});

// ---- Employees ----

module.exports.listEmployees = handle(async (req, res) => {
  const employees = await require('../services/employees').list({ includeArchived: req.query.includeArchived === 'true' });
  // Custody and loans apart (owner's request 2026-10-04); the accounts the screen moves money to
  const custody = require('../services/custody');
  // Each kept in its own currency (USD, LYD): { custody: { USD: accountId, LYD: accountId }, loan: ... }
  const [held, lent, custodyAccounts, loanAccounts] = await Promise.all([custody.balances('custody'), custody.balances('loan'), custody.accountsOf('custody'), custody.accountsOf('loan')]);
  const ids = (rows) => Object.fromEntries(rows.map((row) => [row.currency, row.account._id]));
  const none = { USD: 0, LYD: 0 };
  res.json({
    accounts: { custody: ids(custodyAccounts), loan: ids(loanAccounts) },
    results: employees.map((employee) => ({ ...employee, custody: held.get(String(employee._id)) || none, loan: lent.get(String(employee._id)) || none })),
  });
});

// ---- Treasury ----

module.exports.accountBalance = handle(async (req, res) => {
  if (!isObjectId(req.params.id)) throw badRequest('الحساب غير صالح');
  res.json(await getBalance(req.params.id));
});

// ---- Bank reconciliation ----

module.exports.listBankLines = handle(async (req, res) => {
  if (!isObjectId(req.query.accountId)) throw badRequest('اختر الحساب');
  const query = { accountId: req.query.accountId };
  const { lineStatus, linkage, direction, from, to, search } = req.query;
  if (lineStatus) {
    if (!['unmatched', 'matched', 'created_entry', 'ignored'].includes(lineStatus)) throw badRequest('حالة الكشف غير صالحة');
    query.lineStatus = lineStatus;
  }
  if (linkage && !['unlinked', 'linked', 'order', 'bill', 'refund', 'pending_refund'].includes(linkage)) throw badRequest('فلتر الربط غير صالح');
  const orderLinks = [{ orderId: { $ne: null } }];
  const billLinks = [{ billId: { $ne: null } }];
  const refundLinks = ['customerRefundId', 'receiptId', 'creditNoteId', 'legacyWalletStatementId'].map(field => ({ [field]: { $ne: null } }));
  // A statement matched to an existing payment can carry its link through the journal
  // entry instead of direct billId/orderId fields. Suggestions alone are never links.
  if (linkage && linkage !== 'pending_refund') {
    const entries = await JournalEntry.find({ 'lines.accountId': oid(req.query.accountId) }).select('lines.orderId lines.apKey source.model').lean();
    const withEntries = (conditions, ids) => { if (ids.length) conditions.push({ entryId: { $in: ids } }, { matchedEntryIds: { $in: ids } }); };
    const billIds = [...new Set(entries.flatMap(entry => entry.lines.map(line => String(line.apKey || '').replace(/^BILL:/, '')).filter(id => isObjectId(id))))];
    const orderBillIds = billIds.length ? await docs.SupplierBill.distinct('_id', { _id: { $in: billIds }, lines: { $elemMatch: { orderId: { $ne: null } } } }) : [];
    const orderBills = new Set(orderBillIds.map(String));
    if (orderBillIds.length) orderLinks.push({ billId: { $in: orderBillIds } });
    withEntries(orderLinks, entries.filter(entry => entry.lines.some(line => line.orderId || (line.apKey?.startsWith('BILL:') && orderBills.has(line.apKey.slice(5))))).map(entry => entry._id));
    withEntries(billLinks, entries.filter(entry => entry.lines.some(line => /^BILL:/.test(line.apKey || ''))).map(entry => entry._id));
    withEntries(refundLinks, entries.filter(entry => ['AccountingCustomerRefund', 'AccountingSupplierReceipt'].includes(entry.source?.model)).map(entry => entry._id));
  }
  const links = [...orderLinks, ...billLinks, ...refundLinks];
  if (linkage === 'unlinked') query.$nor = links;
  if (linkage === 'linked') query.$or = links;
  if (linkage === 'order') query.$or = orderLinks;
  if (linkage === 'bill') query.$or = billLinks;
  if (linkage === 'refund') query.$or = refundLinks;
  if (linkage === 'pending_refund') query.pendingRefund = true;
  if (direction && !['in', 'out'].includes(direction)) throw badRequest('اتجاه الحركة غير صالح');
  if (direction) query.amount = direction === 'in' ? { $gt: 0 } : { $lt: 0 };
  if (from || to) {
    const { isDay } = require('../services/dates');
    if ((from && !isDay(from)) || (to && !isDay(to)) || (from && to && from > to)) throw badRequest('نطاق التاريخ غير صالح');
    query.day = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  }
  if (search) {
    if (typeof search !== 'string' || search.length > 200) throw badRequest('نص البحث طويل أو غير صالح');
    const expression = new RegExp(escapeRegex(search.trim()), 'i');
    query.$and = [{ $or: ['description', 'reference', 'counterparty', 'sourceTransactionId'].map(field => ({ [field]: expression })) }];
  }
  const total = await docs.BankStatementLine.countDocuments(query);
  const lines = await docs.BankStatementLine.find(query).sort({ day: -1, _id: -1 }).limit(500)
    .populate({ path: 'matchedEntryIds', select: 'number day status lines.accountId', populate: { path: 'lines.accountId', select: 'code name' } })
    .populate({ path: 'entryId', select: 'number status lines.accountId', populate: { path: 'lines.accountId', select: 'code name' } })
    .populate('billId', 'number').populate('orderId', 'orderId').populate('customerRefundId', 'number walletUsd legacyWalletUsd legacyWalletStatementId status')
    .populate({ path: 'legacyWalletStatementId', select: 'amount currency createdAt description user', populate: { path: 'user', select: 'firstName lastName customerId' } })
    .populate('historicalSettlementPaymentId', 'number day').lean();
  const movements = await bank.unmatchedMovements(req.query.accountId, { includeBalanceAdjustments: true });
  const balance = await getBalance(req.query.accountId);
  const statement = await require('../services/posting/statementClosingBalance').statementClosingBalance(req.query.accountId);
  const bookAtStatement = statement.day ? await getBalance(req.query.accountId, { upToDay: statement.day }) : null;
  // Movements missing from inside the statement, by the breaks of its running balance
  const trail = await require('../services/posting/statementGaps').forAccount(req.query.accountId);
  const trial = process.env.EXIOS_QA === '1' ? await MigrationRun.findOne({ status: 'review', bankTrialEnabled: true }).select('runId').lean() : null;
  // Money the bank shows inside this balance and the books keep apart (a card guarantee)
  const heldAccount = await require('../services/posting/statementHeld').balances(await Account.findById(req.query.accountId).select('statementHeldAccountId').lean(), statement.day);
  res.json({ lines, total, hasMore: total > lines.length, unmatchedMovements: movements.filter(m => !m.balanceAdjustment),
    balanceAdjustments: movements.filter(m => m.balanceAdjustment), bookBalance: balance,
    statementBalance: statement.balance, statementBalanceDay: statement.day, statementBalanceStatus: statement.status,
    bookBalanceAtStatement: bookAtStatement, heldAccount, bankTrialRunId: trial?.runId || null,
    statementTrail: { status: trail.status, checked: trail.checked, withoutBalance: trail.withoutBalance, gaps: trail.gaps.slice(-20), gapCount: trail.gaps.length } });
});

module.exports.importBankLines = handle(async (req, res) => {
  // background: the page follows the progress at GET bank/import/:jobId (large files outlast the request timeout)
  if (req.body.background === true) {
    if (!isObjectId(req.body.accountId)) throw badRequest('اختر الحساب');
    if (!Array.isArray(req.body.rows) || !req.body.rows.length) throw badRequest('لا سطور للاستيراد');
    return res.status(202).json(require('../services/posting/bankImportJobs').start(req.body.accountId, req.body.rows, { req, matchingSettings: req.body.matchingSettings }));
  }
  res.json(await bank.importStatement(req.body.accountId, req.body.rows, { req, matchingSettings: req.body.matchingSettings }));
});
module.exports.bankImportStatus = handle(async (req, res) => {
  const job = require('../services/posting/bankImportJobs').status(req.params.jobId);
  if (!job) return res.status(404).json({ message: 'لم تعد عملية الاستيراد موجودة على الخادم (ربما أُعيد تشغيله). حدّث الصفحة وراجع سطور الكشف؛ إعادة استيراد نفس الملف لا تكرر السطور.' });
  res.json(job);
});
module.exports.bankLineDetails = handle(async (req, res) => {
  res.json(await require('../services/posting/bankLineDetails').details(req.params.id));
});
module.exports.editBankLine = handle(async (req, res) => {
  if (!isObjectId(req.params.id)) throw badRequest('سطر الكشف غير صالح');
  res.json(await inTx(session => bank.editLine(req.params.id, req.body || {}, { session, req })));
});
module.exports.autoMatchBank = handle(async (req, res) => {
  res.json(await inTx((session) => bank.autoMatch(req.body.accountId, { session, req, matchingSettings: req.body.matchingSettings })));
});
module.exports.matchBankLine = handle(async (req, res) => {
  res.json(await inTx((session) => bank.manualMatch(req.params.id, req.body.entryIds || [], { session, req })));
});
module.exports.bankLineEntry = handle(async (req, res) => {
  res.json(await inTx((session) => bank.createEntryForLine(req.params.id, req.body, { session, req })));
});
module.exports.cancelBankLineEntry = handle(async (req, res) => {
  res.json(await inTx((session) => bank.cancelLineEntry(req.params.id, { session, req, reason: req.body?.reason })));
});
// The account each unmatched line most likely belongs to, and the lines that may already be in the books
module.exports.bankSuggestions = handle(async (req, res) => {
  if (!isObjectId(req.query.accountId)) throw badRequest('اختر الحساب');
  // `lineId`: only that line (opening one review), not every unmatched line of the account
  if (req.query.lineId !== undefined && !isObjectId(req.query.lineId)) throw badRequest('سطر الكشف غير صالح');
  res.json(await bank.suggestions(req.query.accountId, { matchingSettings: req.query.matchingSettings, ...(req.query.lineId && { lineIds: [oid(req.query.lineId)] }) }));
});

// The table before importing: each row's status and the account it would go to (nothing saved)
module.exports.classifyBankRows = handle(async (req, res) => {
  if (!isObjectId(req.body?.accountId)) throw badRequest('اختر الحساب');
  res.json({ results: await bank.classifyRows(req.body.accountId, req.body.rows, req.body.matchingSettings) });
});

module.exports.listBankRules = handle(async (req, res) => res.json({ results: await bank.listRules(isObjectId(req.query.accountId) ? req.query.accountId : undefined) }));
module.exports.saveBankRule = handle(async (req, res) => res.status(201).json(await inTx((session) => bank.saveRule(req.body || {}, { session, req }))));
module.exports.deleteBankRule = handle(async (req, res) => res.json(await inTx((session) => bank.deleteRule(req.params.id, { session, req }))));

// Rows read from a PDF statement, for checking before they are imported
module.exports.parseBankPdf = handle(async (req, res) => {
  if (!req.file) throw badRequest('ارفع ملف PDF');
  const { rows, creditCard, format, currency, cardNumber, accountNumber, iban } = await bank.parsePdf(req.file.buffer);
  if (!rows.length) throw badRequest('لم يُقرأ أي سطر من الملف. إن كان الكشف صورة ممسوحة فاطلبه من البنك Excel أو PDF نصي.');
  res.json({ rows, creditCard, format: format || null, currency: currency || null, cardNumber: cardNumber || null, accountNumber: accountNumber || null, iban: iban || null });
});

module.exports.ignoreBankLine = (ignored) => handle(async (req, res) => {
  res.json(await inTx((session) => bank.setIgnored(req.params.id, ignored, { session, req })));
});
module.exports.deleteBankLine = handle(async (req, res) => res.json(await inTx((session) => bank.deleteLine(req.params.id, { session, req }))));

// ---- Expense types (quick expense list) ----

module.exports.listExpenseTypes = handle(async (req, res) => {
  const types = await docs.ExpenseType.find(req.query.active === 'true' ? { isActive: true } : {}).sort({ sortOrder: 1, name: 1 }).populate('accountId', 'code name').lean();
  res.json({ results: types });
});

module.exports.saveExpenseType = handle(async (req, res) => {
  const body = pick(req.body, ['name', 'nameEn', 'accountId', 'defaultOffice', 'isActive', 'sortOrder']);
  if (body.accountId) {
    const account = isObjectId(body.accountId) && await Account.findById(body.accountId).lean();
    if (!account || account.type !== 'expense' || account.isGroup) throw badRequest('اختر حساب مصروف تفصيلي');
  }
  const type = await inTx(async (session) => {
    if (req.params.id) {
      const existing = await docs.ExpenseType.findById(req.params.id).session(session);
      if (!existing) throw notFound('النوع غير موجود');
      const before = existing.toObject();
      Object.assign(existing, body);
      await existing.save({ session });
      await logAudit({ req, action: 'expenseType.update', model: 'AccountingExpenseType', docId: existing._id, before, after: existing }, session);
      return existing;
    }
    if (!body.name || !body.accountId) throw badRequest('الاسم والحساب مطلوبان');
    const [created] = await docs.ExpenseType.create([body], { session });
    await logAudit({ req, action: 'expenseType.create', model: 'AccountingExpenseType', docId: created._id, after: created }, session);
    return created;
  });
  res.json(type);
});

// ---- Lookups for forms ----

// Trips (not warehouses) with the costs recorded on them so far
module.exports.listTrips = handle(async (req, res) => {
  const query = { inventoryType: 'inventoryGoods' };
  if (req.query.status) query.status = req.query.status;
  if (req.query.shippingType) query.shippingType = req.query.shippingType;
  if (req.query.country) query.shippedCountry = req.query.country;
  if (req.query.office) query.inventoryPlace = req.query.office;
  if (req.query.seaLoadType) {
    query.shippingType = 'sea';
    query.seaLoadType = req.query.seaLoadType === 'unknown' ? null : req.query.seaLoadType;
  }
  if (req.query.arrival === 'arrived') query.arrivalDate = { $ne: null };
  if (req.query.arrival === 'not_arrived') query.arrivalDate = null;
  if (req.query.search) query.voyage = new RegExp(escapeRegex(req.query.search), 'i');
  const limit = Math.max(1, Math.min(Math.trunc(Number(req.query.limit)) || 50, 200));
  const page = Math.max(1, Math.trunc(Number(req.query.page)) || 1);
  // Cost filters apply before pagination, including older trips outside the first page.
  const trips = await Inventory.find(query).select('voyage shippingType seaLoadType shippedCountry inventoryPlace status arrivalDate createdAt orders.paymentList._id').sort({ createdAt: -1, _id: -1 }).lean();
  const wip = await resolveAccount('trip_cost_wip');
  const { settings } = await getConfig();
  const costRoles = ['cost_shipping_air', 'cost_shipping_sea', 'cost_shipping_domestic'].map((role) => settings.accountRoles?.[role]).filter(Boolean).map(oid);
  const ids = trips.map((t) => t._id);
  const rows = await JournalEntry.aggregate([
    { $match: { 'lines.tripId': { $in: ids } } },
    { $unwind: '$lines' },
    { $match: { 'lines.tripId': { $in: ids }, 'lines.accountId': { $in: [wip._id, ...costRoles] } } },
    {
      $group: {
        _id: '$lines.tripId',
        inProgress: { $sum: { $cond: [{ $eq: ['$lines.accountId', wip._id] }, { $subtract: ['$lines.debit', '$lines.credit'] }, 0] } },
        recognized: { $sum: { $cond: [{ $ne: ['$lines.accountId', wip._id] }, { $subtract: ['$lines.debit', '$lines.credit'] }, 0] } },
      },
    },
  ]);
  const costs = new Map(rows.map((row) => [String(row._id), row]));
  let results = trips.map((trip) => {
    const cost = costs.get(String(trip._id)) || { inProgress: 0, recognized: 0 };
    return { ...trip, costInProgress: cost.inProgress, costRecognized: cost.recognized, totalCost: cost.inProgress + cost.recognized };
  });
  if (req.query.cost === 'with_cost') results = results.filter(t => t.totalCost !== 0);
  if (req.query.cost === 'without_cost') results = results.filter(t => t.totalCost === 0);
  if (req.query.cost === 'in_progress') results = results.filter(t => t.costInProgress !== 0);
  const pageTrips = results.slice((page - 1) * limit, page * limit);
  const packageIds = [...new Set(pageTrips.flatMap(t => (t.orders || []).map(o => String(o?.paymentList?._id || '')).filter(isObjectId)))].map(oid);
  // Read current package weights from orders; embedded copies on the trip can be stale.
  const weights = packageIds.length ? await Order.aggregate([
    { $match: { 'paymentList._id': { $in: packageIds } } },
    { $unwind: '$paymentList' },
    { $match: { 'paymentList._id': { $in: packageIds } } },
    { $project: { _id: 0, id: '$paymentList._id', weight: '$paymentList.deliveredPackages.weight.total', unit: '$paymentList.deliveredPackages.weight.measureUnit' } },
  ]) : [];
  const byPackage = new Map(weights.map(p => [String(p.id), p]));
  res.json({
    results: pageTrips.map(({ orders, ...trip }) => {
      const packages = [...new Set((orders || []).map(o => String(o?.paymentList?._id || '')))].map(id => byPackage.get(id)).filter(Boolean);
      const sum = unit => packages.filter(p => p.unit === unit).reduce((total, p) => total + (Number(p.weight) || 0), 0);
      return { ...trip, totalKG: sum('KG'), totalCBM: sum('CBM') };
    }),
    total: results.length, page, limit,
  });
});

module.exports.lookupOrders = handle(async (req, res) => {
  const search = String(req.query.search || '').trim();
  if (search.length < 2) return res.json({ results: [] });
  const orders = await Order.find({ orderId: new RegExp(escapeRegex(search), 'i') })
    .select('orderId placedAt totalInvoice isPayment isShipment isCanceled customerInfo.fullName').limit(20).lean();
  res.json({ results: orders });
});

// Open customer claims (receivable keys with a balance) for netting
module.exports.lookupClaims = handle(async (req, res) => {
  if (!isObjectId(req.query.partnerId)) return res.json({ results: [] });
  const receivable = await resolveAccount('customer_receivable');
  const rows = await JournalEntry.aggregate([
    { $match: { 'lines.partnerId': oid(req.query.partnerId), 'lines.accountId': receivable._id } },
    { $unwind: '$lines' },
    { $match: { 'lines.partnerId': oid(req.query.partnerId), 'lines.accountId': receivable._id } },
    { $group: { _id: '$lines.arKey', open: { $sum: { $subtract: ['$lines.debit', '$lines.credit'] } } } },
    { $match: { open: { $gt: 0 } } },
  ]);
  // Order number and tracking number, so a person can tell the claims apart
  const claims = rows.filter((row) => row._id);
  const orderIds = claims.map((row) => String(row._id).split(':')).filter(([kind]) => kind === 'PUR' || kind === 'SHP').map(([, id]) => id).filter(isObjectId);
  const orders = new Map((await Order.find({ _id: { $in: orderIds } }).select('orderId isDeleted paymentList._id paymentList.deliveredPackages.trackingNumber').setOptions({ withDeleted: true }).lean()).map((o) => [String(o._id), o]));
  const label = (arKey) => {
    const [kind, orderId, packageId] = String(arKey).split(':');
    const order = orders.get(orderId);
    if (kind === 'PUR') return `فاتورة شراء - طلب ${order?.orderId || ''}`;
    if (kind === 'SHP') return `شحن ${order?.paymentList?.find((p) => String(p._id) === packageId)?.deliveredPackages?.trackingNumber || ''} - طلب ${order?.orderId || ''}`;
    return 'دين عام';
  };
  res.json({ results: claims.map((row) => ({ arKey: row._id, open: row.open, label: label(row._id) })) });
});

// ---- Alipay (spec 19.5) ----

module.exports.alipayDashboard = handle(async (req, res) => {
  res.json(await require('../services/posting/alipay').dashboard({ from: req.query.from || undefined, to: req.query.to || undefined, accountId: req.query.accountId || undefined }));
});

module.exports.completeYuanPurchase = handle(async (req, res) => {
  res.json(await inTx((session) => require('../services/posting/alipay').completeYuanPurchase(req.params.id, req.body || {}, { session, req })));
});
module.exports.settleYuanPurchase = handle(async (req, res) => {
  res.json(await inTx((session) => require('../services/posting/yuanSettlement').settle(req.params.id, { ...(req.body || {}), initial: false }, { session, req })));
});
