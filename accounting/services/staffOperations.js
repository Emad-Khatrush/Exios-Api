// Everyday operations entered from the system's own screens, not from the accounting section
// (spec 19.1): a trip's costs from the trip page, purchases for an order from the order page, and
// office expenses from the Expenses screen. Staff fill in plain fields (supplier, amount, currency,
// paid from which box); behind each one is an ordinary supplier bill, posted at once.
const mongoose = require('mongoose');
const ErrorHandler = require('../../utils/errorHandler');
const { Vendor, SupplierBill, ExpenseType } = require('../models/documents');
const { JournalEntry } = require('../models');
const Inventory = require('../../models/inventory');
const Order = require('../../models/order');
const User = require('../../models/user');
const { getConfig } = require('./config');
const { runInTransaction } = require('./transaction');
const { createBill } = require('./posting/payables');
const { cancelDocument } = require('./cancel');
const { listMoneyAccounts, moneyAccount } = require('./moneyAccounts');
const { assertOpenPeriod } = require('./periodGuard');
const { isOwner, accessOf } = require('./access');
const { resolveSubCashAccount } = require('./roles');
const { today, toDay, isDay } = require('./dates');

const fail = (message, status = 400) => new ErrorHandler(status, message);
const oid = (value) => new mongoose.Types.ObjectId(String(value));
const validId = (value) => value && mongoose.isValidObjectId(String(value));

const dayOf = (value) => {
  const day = value ? String(value).slice(0, 10) : today();
  if (!isDay(day)) throw fail('التاريخ غير صالح');
  if (day > today()) throw fail('لا يمكن تسجيل عملية بتاريخ في المستقبل');
  return day;
};

// The office and accounting role of whoever is working
async function staffProfile(user) {
  const owner = await isOwner(user);
  const access = await accessOf(user).catch(() => ({ permissions: [] }));
  const fresh = await User.findById(user._id).select('office roles').lean();
  return {
    office: fresh?.office || null,
    // The owner and the accountant record for any office and change anything from accounting
    anyOffice: owner || !!fresh?.roles?.isAccountant,
    canCancel: owner || access.permissions.includes('cancel'),
  };
}

// ---- What the forms list ----

async function options(user, { currency } = {}) {
  const { currencies, offices, settings } = await getConfig();
  const [vendors, accounts, profile] = await Promise.all([
    Vendor.find({ isActive: true, seedKey: { $in: [null, undefined] } }).select('name type defaultCurrency').sort({ name: 1 }).lean(),
    listMoneyAccounts({ currency }),
    staffProfile(user),
  ]);
  // Staff do not choose the cash box (spec v8): cash is their office's sub box; banks and partner
  // accounts stay a choice. The owner and the accountant see every box.
  let shown = accounts;
  if (!profile.anyOffice) {
    const subIds = new Set(Object.values(settings?.subOfficeAccounts?.[profile.office] || {}).map(String));
    shown = accounts.filter((a) => a.kind !== 'cash' || subIds.has(String(a._id)));
  }
  return {
    vendors,
    accounts: shown,
    currencies: [...currencies.values()].filter((c) => c.isActive).map((c) => ({ code: c.code, name: c.name })),
    offices: [...offices.values()].filter((o) => o.isActive !== false).map((o) => ({ code: o.code, name: o.name })),
    office: profile.office,
    anyOffice: profile.anyOffice,
  };
}

async function createVendor({ name, type }) {
  const clean = String(name || '').trim();
  if (clean.length < 2) throw fail('اكتب اسم المورد');
  const existing = await Vendor.findOne({ name: new RegExp(`^${clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).lean();
  if (existing) return existing;
  return Vendor.create({ name: clean, type: ['carrier', 'supplier', 'service', 'funder', 'other'].includes(type) ? type : 'supplier' });
}

// ---- Trip costs and order purchases ----

const billView = (bill, field, id) => {
  const lines = bill.lines.filter((line) => !field || String(line[field]) === String(id));
  return {
    _id: bill._id, number: bill.number, day: bill.day, vendor: bill.vendorId?.name || '', status: bill.status, currency: bill.currency,
    amount: lines.reduce((sum, line) => sum + line.amount, 0), usd: lines.reduce((sum, line) => sum + (line.usd || 0), 0),
    description: lines.map((line) => line.description).join('، '), paid: !!bill.paidImmediatelyFrom, costCategory: lines[0]?.costCategory || null,
    paidFrom: bill.paidImmediatelyFrom?.name || null, createdBy: bill.createdBy ? `${bill.createdBy.firstName || ''} ${bill.createdBy.lastName || ''}`.trim() : '',
    createdById: bill.createdBy?._id || null, createdAt: bill.createdAt, attachments: bill.attachments || [], note: bill.note || '',
  };
};

async function billsOn(field, id) {
  const { settings } = await getConfig();
  const bills = await SupplierBill.find({ [`lines.${field}`]: oid(id), status: { $ne: 'draft' } })
    .populate('vendorId', 'name').populate('createdBy', 'firstName lastName').populate('paidImmediatelyFrom', 'name')
    .sort({ day: -1, createdAt: -1 }).lean();
  const keys = bills.filter(bill => bill.status === 'posted' && !bill.isCreditNote).map(bill => `BILL:${bill._id}`);
  const balances = keys.length ? await JournalEntry.aggregate([
    { $match: { 'lines.apKey': { $in: keys } } }, { $unwind: '$lines' },
    { $match: { 'lines.apKey': { $in: keys } } },
    { $group: { _id: '$lines.apKey', open: { $sum: { $subtract: ['$lines.credit', '$lines.debit'] } } } },
  ]) : [];
  const openByBill = new Map(balances.map(row => [row._id, row.open]));
  return bills.map((bill) => ({ ...billView(bill, field, id),
    canEditFinancial: !bill.isCreditNote && !bill.yuanPurchaseId && bill.lines.every(line => ['trip', 'order', 'expense', 'customs'].includes(line.target)),
    openUsd: bill.status === 'posted' && !bill.isCreditNote ? openByBill.get(`BILL:${bill._id}`) || 0 : undefined,
    paid: bill.status === 'posted' && !bill.isCreditNote && (openByBill.get(`BILL:${bill._id}`) || 0) <= 0,
    editLocked:
    !!((settings?.lockDate && bill.day <= settings.lockDate) || (settings?.migrationGuardDay && bill.day <= settings.migrationGuardDay)) }));
}

async function tripCosts(tripId) {
  if (!validId(tripId)) throw fail('الرحلة غير موجودة', 404);
  const trip = await Inventory.findById(tripId).select('voyage shippingType inventoryType expenses').lean();
  if (!trip || trip.inventoryType !== 'inventoryGoods') throw fail('الرحلة غير موجودة', 404);
  // Recorded on the trip before accounting: shown as they are until the historical migration has
  // turned them into bills (then the bill is shown instead, never both)
  const migrated = new Set((await SupplierBill.find({ 'lines.tripId': oid(tripId), idempotencyKey: /^MIG:TRIPEXP:/ }).select('idempotencyKey').lean())
    .map((bill) => bill.idempotencyKey.split(':')[2]));
  return {
    trip: { _id: trip._id, voyage: trip.voyage, shippingType: trip.shippingType },
    legacy: (trip.expenses || []).filter((e) => !migrated.has(String(e._id)))
      .map((e) => ({ _id: e._id, description: e.description, amount: e.amount, currency: e.currency, rate: e.rate, date: e.date })),
    bills: await billsOn('tripId', tripId),
  };
}

async function orderCosts(orderId) {
  if (!validId(orderId)) throw fail('الطلب غير موجود', 404);
  const order = await Order.findById(orderId).select('orderId').lean();
  if (!order) throw fail('الطلب غير موجود', 404);
  return { order: { _id: order._id, orderId: order.orderId }, bills: await billsOn('orderId', orderId) };
}

// Who may pay from someone's custody: the holder themselves, or the owner, an admin or the accountant
const seesAllCustody = async (user) => !!(user?.roles?.isAdmin || user?.roles?.isAccountant || await isOwner(user));

async function custodyPayer(accountId, employeeId, user) {
  if (!validId(employeeId)) throw fail('اختر الموظف صاحب العهدة');
  const found = validId(accountId) && await require('./custody').staffAccountKind(accountId);
  if (found?.kind !== 'custody') throw fail('دُفعت من: اختر حساب عهدة');
  if (String(employeeId) !== String(user._id) && !await seesAllCustody(user)) throw fail('تدفع من عهدتك أنت فقط', 403);
  return { account: found.account, employeeId: oid(employeeId) };
}

// The custody accounts with who holds what on each: everyone for the owner, an admin or the
// accountant; only their own for anyone else (trip costs paid from custody)
async function custodyOptions(user) {
  const custody = require('./custody');
  const all = await seesAllCustody(user);
  const results = [];
  for (const { account } of await custody.accountsOf('custody')) {
    const { currency, results: holders } = await custody.holders(account._id);
    const shown = all ? holders : holders.filter((h) => String(h._id) === String(user._id));
    if (shown.length) results.push({ _id: account._id, name: account.name, currency, holders: shown });
  }
  return { results };
}

// One cost line on a trip or an order: paid on the spot from a box (in that box's currency), or
// owed to the supplier (paid later from Supplier payments)
async function addCost(target, targetId, input, req, sharedLines) {
  const user = req.user;
  const day = dayOf(input.day);
  await assertOpenPeriod(user, day);
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || !(amount > 0)) throw fail('المبلغ يجب أن يكون أكبر من صفر');
  let vendorId = input.vendorId;
  if (!input.withoutVendor && !validId(vendorId)) vendorId = (await createVendor({ name: input.vendorName, type: target === 'trip' ? 'carrier' : 'supplier' }))._id;
  // Paid from an employee's custody (owner's request 2026-11-02): staff from their own, the owner,
  // an admin or the accountant from anyone's; the payment refuses more than they hold
  const custodyHolder = input.employeeId ? await custodyPayer(input.payFromAccountId, input.employeeId, user) : null;
  let payFrom = custodyHolder ? custodyHolder.account : input.payFromAccountId ? await moneyAccount(input.payFromAccountId, { what: 'دُفعت من' }) : null;
  // Cash paid by staff comes out of their office's sub box (spec v8)
  if (payFrom && !custodyHolder && (payFrom.cashKind || 'cash') === 'cash' && !payFrom.subBox) {
    const profile = await staffProfile(user);
    const sub = !profile.anyOffice && profile.office && await resolveSubCashAccount(profile.office, payFrom.currency || 'USD');
    if (sub) payFrom = sub;
  }
  const currency = payFrom ? (payFrom.currency || 'USD') : String(input.currency || 'USD');
  const rate = Number(input.rate) > 0 ? Number(input.rate) : undefined;
  const label = target === 'trip' ? 'مصروف رحلة' : 'مشتريات الطلب';
  return runInTransaction(async (session) => {
    await assertOpenPeriod(req.user, day, { session });
    return createBill({
      vendorId, withoutVendor: input.withoutVendor, day, currency, rate, idempotencyKey: input.idempotencyKey || undefined,
    duplicateDecision: input.duplicateDecision, duplicateReason: input.duplicateReason, duplicateFingerprint: input.duplicateFingerprint,
    paidImmediatelyFrom: payFrom?._id, ...(custodyHolder && { employeeId: custodyHolder.employeeId }), note: input.note, enteredFrom: target,
    lines: sharedLines || [{
      description: String(input.description || '').trim() || label, amount, target, [target === 'trip' ? 'tripId' : 'orderId']: targetId,
      // A trip's cost by kind (spec v8): customs is a cost of the trip itself, shared by weight
      ...(target === 'trip' && ['shipping', 'customs', 'clearance', 'transport', 'other'].includes(input.costCategory) && { costCategory: input.costCategory }),
    }],
  }, { session, req });
  });
}

const addTripCost = (tripId, input, req) => addCost('trip', tripId, input, req);
const addOrderCost = (orderId, input, req) => addCost('order', orderId, input, req);

// Staff may take back what they entered themselves, the same day (Libya time) and in an open
// period. Anything else is cancelled by the accountant or the owner from accounting.
async function assertOwnSameDay(bill, user) {
  const profile = await staffProfile(user);
  if (profile.canCancel) return profile;
  if (String(bill.createdBy) !== String(user._id)) throw fail('يمكنك تعديل أو حذف ما أدخلته أنت فقط. اطلب من المحاسب.', 403);
  if (toDay(bill.createdAt) !== today()) throw fail('التعديل والحذف في نفس يوم الإدخال فقط. بعده يطلب من المحاسب.', 403);
  await assertOpenPeriod(user, bill.day);
  return profile;
}

async function cancelOwnBill(billId, req, reason) {
  if (!validId(billId)) throw fail('الفاتورة غير موجودة', 404);
  const bill = await SupplierBill.findById(billId).lean();
  if (!bill || bill.status === 'draft') throw fail('الفاتورة غير موجودة', 404);
  if (bill.status === 'canceled') throw fail('ملغاة مسبقاً');
  await assertOwnSameDay(bill, req.user);
  return runInTransaction((session) => cancelDocument('AccountingSupplierBill', bill._id, { session, req, reason: reason || 'حذف من شاشة الإدخال' }));
}

// ---- Office expenses (the system's Expenses screen) ----

// The cash boxes of an office by currency: an office expense is paid from the office's own box
async function officeBoxes(office) {
  const { settings, accountsById } = await getConfig();
  // The office's sub boxes when it has them (spec v8), else its main boxes
  const map = { ...(settings?.officeAccounts?.[office] || {}), ...(settings?.subOfficeAccounts?.[office] || {}) };
  return Object.entries(map)
    .map(([currency, id]) => accountsById.get(String(id)))
    .filter((account) => account && account.isActive && account.isCash && (account.cashKind || 'cash') === 'cash')
    .map((account) => ({ currency: account.currency || 'USD', accountId: account._id, name: account.name }));
}

async function officeFor(user, requested) {
  const profile = await staffProfile(user);
  const { offices } = await getConfig();
  const office = profile.anyOffice && requested ? requested : profile.office;
  if (!office) throw fail('لم يُحدَّد مكتبك بعد. اطلب من المالك تحديد مكتبك من المحاسبة ← الصلاحيات.');
  if (!offices.has(office)) throw fail('المكتب غير معروف');
  return { office, profile };
}

async function officeExpenseOptions(user, requestedOffice) {
  const profile = await staffProfile(user);
  const { offices } = await getConfig();
  const office = profile.anyOffice ? (requestedOffice || profile.office) : profile.office;
  const types = await ExpenseType.find({ isActive: true }).select('name nameEn sortOrder').sort({ sortOrder: 1, name: 1 }).lean();
  return {
    office,
    officeName: office ? offices.get(office)?.name || office : null,
    anyOffice: profile.anyOffice,
    offices: profile.anyOffice ? [...offices.values()].filter((o) => o.isActive !== false).map((o) => ({ code: o.code, name: o.name })) : [],
    types: types.map((t) => ({ _id: t._id, name: t.name })),
    currencies: office ? (await officeBoxes(office)).map((b) => b.currency) : [],
    // The custody this staff member holds, which they may pay expenses from: { USD, LYD }
    custody: (await require('./custody').balances('custody')).get(String(user._id)) || { USD: 0, LYD: 0 },
  };
}

async function officeExpenseTrips({ search = '', id } = {}) {
  const query = { inventoryType: 'inventoryGoods' };
  if (id) {
    if (!validId(id)) throw fail('الرحلة غير صالحة');
    query._id = oid(id);
  } else if (String(search).trim()) {
    query.voyage = { $regex: String(search).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  }
  return Inventory.find(query).select('voyage shippingType inventoryPlace status').sort({ createdAt: -1 }).limit(50).lean();
}

const expenseView = (bill) => ({
  _id: bill._id, number: bill.number, day: bill.day, office: bill.office, type: bill.expenseTypeId?.name || '', expenseTypeId: bill.expenseTypeId?._id || bill.expenseTypeId,
  amount: bill.total ?? bill.lines.reduce((sum, line) => sum + line.amount, 0), currency: bill.currency, usd: bill.totalUsd, note: bill.note || '',
  attachments: bill.attachments || [], status: bill.status, createdAt: bill.createdAt,
  paidFrom: bill.employeeId ? 'custody' : 'box',
  target: bill.lines?.[0]?.target === 'trip' ? 'trip' : 'expense',
  tripId: bill.lines?.[0]?.tripId?._id || bill.lines?.[0]?.tripId || null,
  tripName: bill.lines?.[0]?.tripId?.voyage || '',
  costCategory: bill.lines?.[0]?.costCategory || 'other',
  createdBy: bill.createdBy?._id ? { _id: bill.createdBy._id, name: `${bill.createdBy.firstName || ''} ${bill.createdBy.lastName || ''}`.trim() } : bill.createdBy,
  editable: bill.status === 'posted' && toDay(bill.createdAt) === today(),
  cancelReason: bill.cancelReason, replaces: bill.replaces,
});

// What a staff member sees: only their own expenses, no totals
async function myExpenses(user, { limit = 100 } = {}) {
  const bills = await SupplierBill.find({ officeExpense: true, createdBy: user._id, status: 'posted' })
    .populate('expenseTypeId', 'name').populate('lines.tripId', 'voyage').sort({ day: -1, createdAt: -1 }).limit(Math.min(Number(limit) || 100, 500)).lean();
  return bills.map(expenseView);
}

// `holder`: the employee whose custody pays, when the accountant records it for them (owner's
// request 2026-11-02); otherwise the user pays from their own custody or their office's box
async function buildExpense(input, user, files, holder = null) {
  const { office } = holder ? await holderOffice(holder, input.office) : await officeFor(user, input.office);
  const day = dayOf(input.day);
  await assertOpenPeriod(user, day);
  if (!validId(input.expenseTypeId)) throw fail('اختر نوع المصروف');
  const type = await ExpenseType.findById(input.expenseTypeId).lean();
  if (!type || !type.isActive) throw fail('نوع المصروف غير متاح');
  const amount = Number(input.amount);
  if (!(amount > 0)) throw fail('المبلغ يجب أن يكون أكبر من صفر');
  const currency = String(input.currency || '');
  const vendor = await Vendor.findOne({ seedKey: 'cash_expenses' }).lean();
  if (!vendor) throw fail('إعداد المحاسبة غير مكتمل (مورد المصروفات النقدية)');
  const note = String(input.note || '').trim();
  const target = input.target || 'expense';
  if (!['expense', 'trip'].includes(target)) throw fail('اختر وجهة المصروف');
  const line = { description: note ? `${type.name} - ${note}` : type.name, amount, target, office };
  if (target === 'trip') {
    if (!validId(input.tripId) || !await Inventory.exists({ _id: input.tripId, inventoryType: 'inventoryGoods' })) throw fail('اختر رحلة صحيحة للمصروف');
    if (input.costCategory && !['shipping', 'customs', 'clearance', 'transport', 'other'].includes(input.costCategory)) throw fail('تصنيف مصروف الرحلة غير صالح');
    line.tripId = oid(input.tripId);
    line.costCategory = input.costCategory || 'other';
  } else {
    line.accountId = type.accountId;
  }
  // Paid from the custody the staff member holds (owner's request 2026-10-04), in the custody's own
  // currency: a dinar expense from the dinar custody, valued at what that custody cost
  if (holder || input.payFrom === 'custody') {
    const payer = holder || user;
    const custody = require('./custody');
    const account = await custody.accountOf('custody', currency);
    if (!account) throw fail(`لا توجد عهدة بعملة ${currency || ''}`);
    const decimals = await require('./posting/common').decimalsOf(currency);
    const held = (await custody.heldMinor(account, payer._id)) / 10 ** decimals;
    if (Math.round(amount * 10 ** decimals) > Math.round(held * 10 ** decimals)) throw fail(`${holder ? 'عهدة الموظف' : 'عهدتك'} بعملة ${currency} (${held}) لا تكفي لهذا المصروف`);
    return {
      vendorId: vendor._id, day, currency, paidImmediatelyFrom: account._id, employeeId: payer._id, isQuickExpense: true, officeExpense: true, office,
      expenseTypeId: type._id, enteredFrom: 'officeExpense', note, attachments: files,
      lines: [line],
    };
  }
  const box = (await officeBoxes(office)).find((b) => b.currency === currency);
  if (!box) throw fail(`لا توجد خزينة ${currency || ''} لهذا المكتب`);
  return {
    vendorId: vendor._id, day, currency, paidImmediatelyFrom: box.accountId, isQuickExpense: true, officeExpense: true, office,
    expenseTypeId: type._id, enteredFrom: 'officeExpense', note, attachments: files,
    lines: [line],
  };
}

// The office of an expense the accountant records from an employee's custody: the one chosen, else
// the employee's own office
async function holderOffice(holder, requested) {
  const { offices } = await getConfig();
  if (requested && offices.has(requested)) return { office: requested };
  const { office } = await staffProfile(holder);
  if (!office || !offices.has(office)) throw fail('اختر المكتب الذي صُرف فيه المصروف');
  return { office };
}

// The accountant settles an employee's custody with an expense they paid from it (Employees screen)
async function createCustodyExpenseFor(employeeId, input, files, req) {
  if (!validId(employeeId)) throw fail('الموظف غير موجود', 404);
  const holder = await User.findById(employeeId).select('firstName lastName office roles').lean();
  if (!holder) throw fail('الموظف غير موجود', 404);
  const data = await buildExpense({ ...input, payFrom: 'custody' }, req.user, files || [], holder);
  return runInTransaction(async (session) => {
    await assertOpenPeriod(req.user, data.day, { session });
    return createBill({ ...data, idempotencyKey: input.idempotencyKey || undefined }, { session, req });
  });
}

async function createOfficeExpense(input, files, req) {
  const data = await buildExpense(input, req.user, files || []);
  return runInTransaction(async (session) => {
    await assertOpenPeriod(req.user, data.day, { session });
    return createBill({ ...data, idempotencyKey: input.idempotencyKey || undefined }, { session, req });
  });
}

async function loadExpense(id) {
  if (!validId(id)) throw fail('المصروف غير موجود', 404);
  const bill = await SupplierBill.findOne({ _id: id, officeExpense: true }).lean();
  if (!bill) throw fail('المصروف غير موجود', 404);
  if (bill.status !== 'posted') throw fail('المصروف ملغى');
  return bill;
}

// An edit is a cancellation (its entry reversed) and a new expense in its place, in one go
async function updateOfficeExpense(id, input, files, req) {
  const old = await loadExpense(id);
  await assertOwnSameDay(old, req.user);
  const data = await buildExpense({
    office: old.office, day: old.day, expenseTypeId: old.expenseTypeId, amount: old.total, currency: old.currency, note: old.note,
    payFrom: old.employeeId ? 'custody' : undefined,
    target: old.lines?.[0]?.target || 'expense', tripId: old.lines?.[0]?.tripId, costCategory: old.lines?.[0]?.costCategory,
    // A field sent empty keeps its old value, except the note, which may be cleared
    ...Object.fromEntries(Object.entries(input).filter(([field, value]) => value !== undefined && (value !== '' || field === 'note'))),
  }, req.user, files?.length ? files : old.attachments || [],
  // Recorded by the accountant from another employee's custody: it stays on that custody
  old.employeeId && String(old.employeeId) !== String(req.user._id) ? await User.findById(old.employeeId).select('firstName lastName office roles').lean() : null);
  return runInTransaction(async (session) => {
    await assertOpenPeriod(req.user, data.day, { session });
    await cancelDocument('AccountingSupplierBill', old._id, { session, req, reason: 'تعديل من شاشة المصروفات' });
    const created = await createBill({ ...data, replaces: old._id }, { session, req });
    await SupplierBill.updateOne({ _id: old._id }, { $set: { replacedBy: created._id } }, { session });
    return created;
  });
}

async function deleteOfficeExpense(id, req) {
  const bill = await loadExpense(id);
  await assertOwnSameDay(bill, req.user);
  return runInTransaction((session) => cancelDocument('AccountingSupplierBill', bill._id, { session, req, reason: 'حذف من شاشة المصروفات' }));
}

// The accountant's and owner's review: every office's expenses, with receipts
async function reviewOfficeExpenses({ office, createdBy, expenseTypeId, from, to, status, limit = 300 } = {}) {
  const query = { officeExpense: true };
  if (office) query.office = office;
  if (validId(createdBy)) query.createdBy = oid(createdBy);
  if (validId(expenseTypeId)) query.expenseTypeId = oid(expenseTypeId);
  if (status) query.status = status;
  if (from || to) {
    query.day = {};
    if (from) query.day.$gte = from;
    if (to) query.day.$lte = to;
  }
  const bills = await SupplierBill.find(query).populate('expenseTypeId', 'name').populate('lines.tripId', 'voyage').populate('createdBy', 'firstName lastName')
    .sort({ day: -1, createdAt: -1 }).limit(Math.min(Number(limit) || 300, 2000)).lean();
  const staff = await SupplierBill.distinct('createdBy', { officeExpense: true });
  const people = await User.find({ _id: { $in: staff } }).select('firstName lastName').lean();
  return {
    results: bills.map(expenseView),
    staff: people.map((p) => ({ _id: p._id, name: `${p.firstName || ''} ${p.lastName || ''}`.trim() })),
    types: (await ExpenseType.find({}).select('name').sort({ sortOrder: 1 }).lean()).map((t) => ({ _id: t._id, name: t.name })),
  };
}

// ---- Staff offices (owner, Accounting > Access) ----

async function staffOffices() {
  const users = await User.find({ $or: [{ 'roles.isEmployee': true }, { 'roles.isAdmin': true }, { 'roles.isAccountant': true }] })
    .select('firstName lastName username roles office').sort({ firstName: 1 }).lean();
  return users.map((u) => ({
    _id: u._id, name: `${u.firstName || ''} ${u.lastName || ''}`.trim(), username: u.username, office: u.office || null,
    role: u.roles?.isAdmin ? 'admin' : u.roles?.isAccountant ? 'accountant' : 'employee',
  }));
}

async function setStaffOffice(userId, office) {
  if (!validId(userId)) throw fail('المستخدم غير صالح');
  const { offices } = await getConfig();
  if (office && !offices.has(office)) throw fail('المكتب غير معروف');
  const user = await User.findById(userId).select('roles').lean();
  if (!user || !(user.roles?.isEmployee || user.roles?.isAdmin || user.roles?.isAccountant)) throw fail('المكتب يُحدَّد للموظفين فقط');
  await User.updateOne({ _id: userId }, office ? { $set: { office } } : { $unset: { office: 1 } });
  return { userId, office: office || null };
}

// ---- Shared costs of a bill of lading (owner 2026-12-02) ----
// One cost (the carrier's invoice, clearance...) over the trips linked to a بوليصة مجمّعة: split by
// the trips' weight, or by shares typed by hand, over all the trips or only the chosen ones. One
// supplier bill, a line per trip, so each trip's cost and its packages' share follow.
const COST_CATEGORIES = ['shipping', 'customs', 'clearance', 'transport', 'other'];
const cents = (value) => Math.round(Number(value || 0) * 100);

const consolidationSplit = (id, amount, tripIds) => require('./tripConsolidation').split(id, amount, tripIds);

async function addConsolidationCost(id, input, req) {
  const consolidations = require('./tripConsolidation');
  const consolidation = await consolidations.loadConsolidation(id);
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || !(amount > 0)) throw fail('المبلغ يجب أن يكون أكبر من صفر');
  if (input.withoutVendor && !input.payFromAccountId) throw fail('غير المدفوع يبقى ديناً على مورد: اختر المورد أو اختر من أين دُفع');
  const members = new Set(consolidation.tripIds.map(String));
  let parts;
  if (Array.isArray(input.shares) && input.shares.length) {
    if (input.shares.some((share) => !members.has(String(share.tripId)))) throw fail('رحلة ليست من رحلات البوليصة المجمّعة');
    if (input.shares.some((share) => !Number.isFinite(Number(share.amount)) || Number(share.amount) < 0)) throw fail('حصة رحلة غير صالحة');
    if (input.shares.reduce((sum, share) => sum + cents(share.amount), 0) !== cents(amount)) throw fail('مجموع حصص الرحلات يجب أن يساوي المبلغ');
    parts = input.shares.map((share) => ({ tripId: String(share.tripId), amount: cents(share.amount) / 100 }));
  } else {
    const split = await consolidationSplit(id, amount, input.tripIds);
    if (!split.trips.some((trip) => trip.ratio > 0)) throw fail('لا وزن للرحلات المختارة: اكتب حصة كل رحلة بيدك');
    parts = split.trips.map((trip) => ({ tripId: String(trip.tripId), amount: trip.amount }));
  }
  parts = parts.filter((part) => part.amount > 0);
  if (!parts.length) throw fail('لا رحلة عليها مبلغ');
  const description = String(input.description || '').trim() || `مصروف مشترك للبوليصة ${consolidation.billOfLading || ''}`.trim();
  const costCategory = COST_CATEGORIES.includes(input.costCategory) ? input.costCategory : undefined;
  const lines = parts.map((part) => ({
    description, amount: part.amount, target: 'trip', tripId: part.tripId, consolidationId: consolidation._id, ...(costCategory && { costCategory }),
  }));
  return addCost('trip', null, { ...input, withoutVendor: !!input.withoutVendor }, req, lines);
}

// The panel's list: each shared cost with each trip's share, and what each trip carries in all
async function consolidationCosts(id) {
  const consolidations = require('./tripConsolidation');
  const consolidation = await consolidations.loadConsolidation(id);
  const trips = await consolidations.tripSummaries(consolidation.tripIds);
  const voyages = new Map(trips.map((trip) => [String(trip._id), trip.voyage]));
  const views = await billsOn('consolidationId', id);
  const raw = new Map((await SupplierBill.find({ _id: { $in: views.map((v) => v._id) } }).select('lines').lean()).map((b) => [String(b._id), b]));
  const totals = new Map(trips.map((trip) => [String(trip._id), 0]));
  const bills = views.map((view) => {
    const shares = raw.get(String(view._id)).lines.filter((line) => String(line.consolidationId || '') === String(id))
      .map((line) => ({ tripId: line.tripId, voyage: voyages.get(String(line.tripId)) || '', amount: line.amount, usd: line.usd || 0 })); // usd in cents, as the ledger keeps it
    if (view.status === 'posted') shares.forEach((share) => totals.set(String(share.tripId), (totals.get(String(share.tripId)) || 0) + share.usd));
    return { ...view, total: view.amount, shares };
  });
  return {
    consolidationId: consolidation._id, billOfLading: consolidation.billOfLading || '', locked: await consolidations.isLocked(id), trips, bills,
    totals: trips.map((trip) => ({ tripId: trip._id, voyage: trip.voyage, usd: (totals.get(String(trip._id)) || 0) / 100 })),
  };
}

module.exports = {
  options, createVendor, tripCosts, orderCosts, addTripCost, addOrderCost, cancelOwnBill,
  officeExpenseOptions, officeExpenseTrips, myExpenses, createOfficeExpense, createCustodyExpenseFor, custodyOptions, updateOfficeExpense, deleteOfficeExpense, reviewOfficeExpenses,
  staffOffices, setStaffOffice, staffProfile, consolidationSplit, addConsolidationCost, consolidationCosts,
};
