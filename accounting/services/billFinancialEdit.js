const crypto = require('crypto');
const mongoose = require('mongoose');
const { JournalEntry } = require('../models');
const { SupplierBill, SupplierPayment, SupplierReceipt, BankStatementLine, Netting } = require('../models/documents');
const { getConfig } = require('./config');
const { lockPeriod } = require('./periodLock');
const { reverseSourceEntries } = require('./cancel');
const { RateBook, toCurrencyMinor } = require('./posting/common');
const payables = require('./posting/payables');
const { logAudit } = require('./audit');
const { resolveAccount } = require('./roles');
const { isDay, today } = require('./dates');
const ErrorHandler = require('../../utils/errorHandler');
const Order = require('../../models/order');
const fail = message => new ErrorHandler(400, message);
const idOf = value => value ? String(value._id || value) : '';
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const TARGETS = ['trip', 'order', 'expense', 'customs'];
const lineView = line => ({ description: String(line.description || '').trim(), amount: Number(line.amount), target: line.target,
  office: line.office || '', accountId: idOf(line.accountId), tripId: idOf(line.tripId), orderId: idOf(line.orderId),
  packageId: idOf(line.packageId), costCategory: line.costCategory || '', purchaseItemId: idOf(line.purchaseItemId) });
const financialView = line => { const { description, ...rest } = lineView(line); return rest; };

// Only undo a migration's assumed payment, never a real cash/bank payment.
async function assumedPayment(bill, payments, receipts, notes, nettings, session) {
  if (!bill.isHistorical || bill.paidBeforeCount || bill.isCreditNote || bill.yuanPurchaseId
    || payments.length !== 1 || receipts.length || notes.length || nettings.length) {
    throw fail('معالجة السداد التاريخي (غير مدفوعة أو إغلاق بالقيمة الجديدة) متاحة لسداد تاريخي افتراضي منفرد فقط؛ راجع الدفعات والتسويات المرتبطة');
  }
  const payment = payments[0];
  const suspense = await resolveAccount('migration_suspense');
  if (!payment.isHistorical || !payment.migrationRunId || payment.migrationRunId !== bill.migrationRunId
    || idOf(payment.autoFromBillId) !== idOf(bill._id)
    || idOf(payment.fromAccountId) !== idOf(suspense._id) || payment.allocations.length !== 1
    || payment.advanceUsd || payment.costDifferenceUsd || payment.fromAdvance) {
    throw fail('هذا السداد ليس افتراضيًا من المعلّق؛ السداد المسجل على خزينة أو بنك يُراجع من مستنده الأصلي');
  }
  const entry = await JournalEntry.findById(payment.entryId).session(session || null).lean();
  const amount = payment.allocations[0].amountUsd;
  const key = payables.billKey(bill._id);
  if (!entry || entry.status !== 'posted' || !entry.isHistorical || entry.migrationRunId !== payment.migrationRunId
    || entry.reversalOf || entry.lines.length !== 2
    || !(amount > 0) || entry.lines.some(line => line.currency !== 'USD')
    || entry.lines.filter(line => line.apKey === key).reduce((sum, line) => sum + line.debit - line.credit, 0) !== amount
    || entry.lines.filter(line => idOf(line.accountId) === idOf(suspense._id)).reduce((sum, line) => sum + line.credit - line.debit, 0) !== amount) {
    throw fail('قيد السداد التاريخي يحتاج مراجعة قبل تصحيحه');
  }
  const { account: counterpart, closure } = await require('./posting/historicalPaymentCounterpart').counterpartFor(payment, entry, suspense, { session });
  if (suspense.isCash || counterpart.isCash) throw fail('حساب تصحيح السداد التاريخي يجب ألا يكون خزينة أو بنكًا');
  // Earlier "close at the new value" adjustments are part of what this payment settles
  const adjustments = await settlementAdjustments(payment, key, session);
  const adjustUsd = adjustments.reduce((sum, row) => sum + row.apUsd, 0);
  return { payment, entry, baseAmount: amount, amount: amount + adjustUsd, adjustments,
    counterpart: { _id: counterpart._id, name: counterpart.name }, closure };
}

// Entries that grew or shrank an assumed historical payment to a corrected bill value
// (owner's decision 2026-11-06: the difference goes to opening balance, never a cash box)
async function settlementAdjustments(payment, key, session) {
  const entries = await JournalEntry.find({ eventType: 'HISTORICAL_PAYMENT_ADJUST', 'source.id': payment._id, status: 'posted', reversalOf: null })
    .session(session || null).lean();
  return entries.map(entry => ({ _id: entry._id, apUsd: entry.lines.filter(line => line.apKey === key).reduce((sum, line) => sum + line.debit - line.credit, 0) }));
}

// The assumed historical payment that an earlier correction marked as unpaid, while its
// correction can still be undone exactly (owner's request 2026-11-06: undo a wrong "unpaid").
async function reopenedPayment(bill, session) {
  if (!bill || bill.status !== 'posted' || !bill.isHistorical || bill.paidBeforeCount || bill.isCreditNote || bill.yuanPurchaseId || bill.paymentId) return null;
  const payment = await SupplierPayment.findOne({ autoFromBillId: bill._id, status: 'canceled', isHistorical: true, reversalEntryId: { $ne: null } })
    .sort({ canceledAt: -1 }).session(session || null).lean();
  if (!payment || payment.allocations.length !== 1) return null;
  const [correction, entry] = await Promise.all([
    JournalEntry.findById(payment.reversalEntryId).session(session || null).lean(),
    JournalEntry.findById(payment.entryId).session(session || null).lean(),
  ]);
  const amount = payment.allocations[0].amountUsd;
  const key = payables.billKey(bill._id);
  if (!correction || correction.eventType !== 'HISTORICAL_PAYMENT_REOPEN' || correction.status !== 'posted' || correction.reversalOf
    || !entry || entry.status !== 'posted' || !(amount > 0)
    || correction.lines.filter(line => line.apKey === key).reduce((sum, line) => sum + line.credit - line.debit, 0) !== amount) return null;
  return { payment, correction, amount };
}

async function restorableHistoricalPayment(bill) {
  const found = await reopenedPayment(bill);
  return found ? { paymentId: found.payment._id, number: found.payment.number, amountUsd: found.amount } : null;
}

async function restoringPayment(bill, payments, receipts, notes, nettings, session) {
  const found = await reopenedPayment(bill, session);
  if (!found || payments.length || receipts.length || notes.length || nettings.length) {
    throw fail('استرجاع السداد التاريخي متاح فقط لفاتورة أُلغي سدادها التاريخي المفترض ولم تُسجَّل عليها دفعات أو تسويات بعده');
  }
  return found;
}

// Read-only preparation is shared by the preview and commit. Nothing is posted
// until the exact preview fingerprint is confirmed in a transaction.
async function prepare(id, input, { session, settings: lockedSettings } = {}) {
  if (!mongoose.isValidObjectId(id)) throw fail('رقم الفاتورة غير صالح');
  const bill = await SupplierBill.findById(id).session(session || null).lean();
  if (!bill || bill.status !== 'posted') throw fail('اختر فاتورة مُرحّلة غير ملغاة');
  const { settings: cached } = await getConfig();
  const settings = lockedSettings || cached;
  const historicalPayment = input.historicalPayment || 'preserve';
  if (!['preserve', 'unpaid', 'restore', 'settle'].includes(historicalPayment)) throw fail('اختر معالجة السداد التاريخي');
  if (settings?.lockDate && bill.day <= settings.lockDate) throw fail(`الفترة مقفلة حتى ${settings.lockDate}؛ لا يمكن تعديل الفاتورة`);
  if (settings?.migrationGuardDay && bill.day <= settings.migrationGuardDay) throw fail('الفاتورة ضمن فترة الترحيل قيد المراجعة');
  if (new Date(input.updatedAt).getTime() !== new Date(bill.updatedAt).getTime()) throw new ErrorHandler(409, 'تغيّرت الفاتورة؛ أعد فتح التعديل');
  const day = input.day;
  if (!isDay(day)) throw fail('تاريخ الفاتورة غير صالح');
  if ((settings?.lockDate && day <= settings.lockDate) || (settings?.migrationGuardDay && day <= settings.migrationGuardDay)) throw fail('لا يمكن نقل الفاتورة إلى فترة مقفلة أو محجوزة للترحيل');
  if (!String(input.reason || '').trim() || String(input.reason).length > 1000) throw fail('سبب التعديل مطلوب، حتى 1000 حرف');
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 100) throw fail('أدخل سطور الفاتورة، حتى 100 سطر');
  const seen = new Set();
  const lines = input.lines.map(row => {
    const previous = row._id && bill.lines.find(line => String(line._id) === String(row._id));
    if (row._id && (!previous || seen.has(String(row._id)))) throw fail('سطر الفاتورة غير صالح أو مكرر');
    if (row._id) seen.add(String(row._id));
    const line = lineView(row);
    if (previous?.purchaseItemId) line.purchaseItemId = previous.purchaseItemId;
    if (!TARGETS.includes(line.target)) throw fail('تعديل القيمة متاح لفواتير الرحلات والطلبات والمصاريف والتخليص؛ الأصول والمخزون وشراء اليوان تُصحّح من مستنداتها المختصة');
    if (!line.description || line.description.length > 1000 || !Number.isFinite(line.amount) || line.amount <= 0) throw fail('أدخل وصفًا ومبلغًا موجبًا لكل سطر');
    // Only the dimensions meaningful to this target are accepted.
    for (const key of ['accountId', 'tripId', 'orderId', 'packageId', 'purchaseItemId']) if (!line[key]) delete line[key];
    if (line.target !== 'trip') { delete line.tripId; delete line.costCategory; }
    else if (!line.costCategory) delete line.costCategory;
    if (!['order', 'customs'].includes(line.target)) { delete line.orderId; delete line.purchaseItemId; }
    if (line.target !== 'customs') delete line.packageId;
    if (line.target !== 'expense') delete line.accountId;
    return { ...line, ...(previous ? { _id: previous._id } : {}) };
  });
  const rate = input.rate == null || input.rate === '' ? undefined : Number(input.rate);
  if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0)) throw fail('سعر الصرف يجب أن يكون موجبًا');
  const merged = { ...bill, vendorId: input.vendorId, vendorRef: String(input.vendorRef || '').trim(), note: String(input.note || '').trim(),
    day, currency: input.currency, rate, lines };
  if (merged.vendorRef.length > 200 || merged.note.length > 5000) throw fail('رقم المورد أو الملاحظات أطول من الحد المسموح');
  const financial = ['unpaid', 'settle'].includes(historicalPayment) || day !== bill.day || merged.currency !== bill.currency || Number(rate || 0) !== Number(bill.rate || 0)
    || JSON.stringify(lines.map(financialView)) !== JSON.stringify(bill.lines.map(financialView));
  if (financial && (bill.yuanPurchaseId || bill.isCreditNote || bill.lines.some(line => !TARGETS.includes(line.target)))) {
    throw fail('هذه الفاتورة مرتبطة بمستند متخصص أو إشعار دائن؛ عدّل القيمة من مستندها الأصلي');
  }
  // A correction preserves the existing payments. Their currency and account
  // must not be revalidated as though a new payment were being made.
  const originItems = [];
  for (const previous of bill.lines.filter(line => line.purchaseItemId)) {
    const replacement = lines.find(line => String(line._id) === String(previous._id));
    if (!replacement || replacement.target !== 'order' || idOf(replacement.orderId) !== idOf(previous.orderId)) {
      throw fail('السطر مرتبط بمشتريات الطلبية؛ يمكن تعديل قيمته مع الاحتفاظ بربطه، ولا يُحذف أو يُنقل إلى طلبية أخرى من هنا');
    }
    const order = await Order.findById(previous.orderId).select('purchaseItems updatedAt').session(session || null).lean();
    const item = order?.purchaseItems?.find(row => String(row._id) === String(previous.purchaseItemId));
    if (!item) throw fail('بند مشتريات الطلبية الأصلي غير موجود');
    originItems.push({ orderId: order._id, updatedAt: order.updatedAt, before: item,
      after: { ...item, description: replacement.description, unitPrice: replacement.amount, currency: merged.currency, date: merged.day } });
  }
  await payables.validateBillInput({ ...merged, paidImmediatelyFrom: undefined, employeeId: undefined,
    // The original purchase item is validated above and updated atomically below.
    lines: merged.lines.map(({ purchaseItemId, ...line }) => line), paidBeforeCount: false }, session, { readOnly: true });
  const [entries, payments, receipts, notes, nettings] = await Promise.all([
    JournalEntry.find({ 'source.model': 'AccountingSupplierBill', 'source.id': bill._id, status: 'posted', reversalOf: null }).session(session || null).lean(),
    SupplierPayment.find({ 'allocations.billId': bill._id, status: 'posted' }).session(session || null).lean(),
    SupplierReceipt.find({ 'allocations.billId': bill._id, status: 'posted' }).session(session || null).lean(),
    SupplierBill.find({ originalBillId: bill._id, status: 'posted' }).session(session || null).lean(),
    Netting.find({ billId: bill._id, status: 'posted' }).session(session || null).lean(),
  ]);
  if (financial) {
    if (!entries.length) throw fail('لم يُعثر على قيود الفاتورة الأصلية');
    if (settings?.lockDate && entries.some(entry => entry.day <= settings.lockDate)) throw fail('للفاتورة قيود في فترة مقفلة؛ لا يمكن تعديل قيمتها');
    if (notes.length && merged.currency !== bill.currency) throw fail('عدّل الإشعارات الدائنة المرتبطة قبل تغيير عملة الفاتورة');
    const entriesIds = [...entries.map(entry => entry._id), ...payments.map(payment => payment.entryId), ...receipts.map(receipt => receipt.entryId)].filter(Boolean);
    const paymentIds = payments.map(payment => payment._id);
    const receiptIds = receipts.map(receipt => receipt._id);
    const bank = await BankStatementLine.findOne({ lineStatus: { $in: ['matched', 'created_entry'] }, $or: [
      { billId: bill._id }, { paymentId: { $in: paymentIds } }, { historicalSettlementPaymentId: { $in: paymentIds } },
      { receiptId: { $in: receiptIds } }, { entryId: { $in: entriesIds } }, { matchedEntryIds: { $in: entriesIds } },
      { groupPaymentIds: { $in: paymentIds } },
    ] }).session(session || null).lean();
    if (bank) throw fail('الفاتورة أو إحدى دفعاتها مطابقة بكشف بنك. فكّ المطابقة من سطر الكشف أولًا، ثم أعد التعديل والمطابقة');
    const targetView = rows => JSON.stringify(rows.map(row => { const { amount, ...target } = financialView(row); return target; }));
    if (payments.some(payment => payment.costDifferenceUsd) && targetView(lines) !== targetView(bill.lines)) throw fail('يوجد فرق تكلفة موزع من دفعة مرتبطة؛ ألغِ تسوية الفرق قبل تغيير جهة تحميل التكلفة');
    if (merged.currency !== bill.currency && (bill.paidBeforeCount || receipts.length || nettings.length)) throw fail('الفاتورة عليها سداد افتتاحي أو استرداد أو مقاصة؛ عالج التسوية المرتبطة قبل تغيير العملة');
  }
  // A bill paid on the spot: by default the money actually paid stays as it was (owner 2026-11-28:
  // 500 yuan paid, the bill corrected to 600, 100 stay owed). Only when the person says the payment
  // amount was a typing mistake too (paidOnSpot 'follow', the 2026-11-17 rule) is the automatic payment
  // replaced by one at the corrected amount and day. That needs the payment alone to settle the bill
  // from a real cash box or bank, in the same currency.
  const paidOnSpot = input.paidOnSpot === 'follow' ? 'follow' : 'keep';
  const spot = financial && historicalPayment === 'preserve' && !bill.isHistorical && payments.length === 1
    && merged.currency === bill.currency && payments[0].currency === bill.currency
    && idOf(payments[0].autoFromBillId) === idOf(bill._id) && !payments[0].isHistorical && !payments[0].fromAdvance
    && !payments[0].advanceUsd && !payments[0].costDifferenceUsd && !receipts.length && !nettings.length && !notes.length ? payments[0] : null;
  const auto = paidOnSpot === 'follow' ? spot : null;
  const autoPayment = auto ? { _id: auto._id, number: auto.number, oldAmount: Number(auto.amount), newAmount: lines.reduce((sum, line) => sum + line.amount, 0),
    oldDay: auto.day, newDay: day, currency: merged.currency, fromAccountId: auto.fromAccountId, employeeId: auto.employeeId } : undefined;
  const reopening = historicalPayment === 'unpaid' ? await assumedPayment(bill, payments, receipts, notes, nettings, session) : null;
  const restoring = historicalPayment === 'restore' ? await restoringPayment(bill, payments, receipts, notes, nettings, session) : null;
  const settling = historicalPayment === 'settle' ? await assumedPayment(bill, payments, receipts, notes, nettings, session) : null;
  const settlementCorrectionDay = reopening || settling ? today() : undefined;
  if (settlementCorrectionDay && settings?.lockDate && settlementCorrectionDay <= settings.lockDate) throw fail('تاريخ تصحيح السداد في فترة مقفلة');
  const rates = new RateBook(session);
  let newUsd = 0;
  for (const line of lines) {
    const minor = await toCurrencyMinor(line.amount, merged.currency);
    const usd = await rates.toUsd(minor, merged.currency, day, rate);
    if (!Number.isSafeInteger(usd) || usd <= 0) throw fail('قيمة السطر بالدولار يجب أن تكون موجبة');
    newUsd += usd;
    if (!Number.isSafeInteger(newUsd)) throw fail('إجمالي الفاتورة يتجاوز الحد المسموح');
  }
  if (!financial) newUsd = bill.totalUsd;
  if (financial && newUsd < notes.reduce((sum, note) => sum + note.totalUsd, 0)) throw fail('قيمة الفاتورة الجديدة أقل من إشعاراتها الدائنة؛ عدّل الإشعارات أولًا');
  const oldOpen = await payables.apBalance(payables.billKey(bill._id), session);
  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  // "Close at the new value": the assumed payment follows the corrected bill, the difference
  // goes to opening balance (owner's decision 2026-11-06), never to a cash box or bank
  let settlementAdjustmentUsd = 0;
  if (settling) {
    settlementAdjustmentUsd = oldOpen + newUsd - bill.totalUsd;
    if (!settlementAdjustmentUsd) throw fail('الفاتورة مغلقة بالكامل بالسداد التاريخي؛ لا فرق لتسويته');
    if (settling.amount + settlementAdjustmentUsd <= 0) throw fail('السداد التاريخي بعد التسوية يجب أن يبقى موجبًا');
    const opening = await resolveAccount('opening_balance');
    if (opening.isCash) throw fail('حساب الرصيد الافتتاحي يجب ألا يكون خزينة أو بنكًا');
    settling.opening = { _id: opening._id, name: opening.name };
    settling.adjustUsd = settlementAdjustmentUsd;
  }
  const fingerprint = hash({ bill, input: merged, entries, payments, receipts, notes, nettings, originItems, newUsd,
    lockDate: settings?.lockDate, migrationGuardDay: settings?.migrationGuardDay, oldOpen, historicalPayment, reopening, restoring, settling, settlementCorrectionDay, autoPayment });
  return { bill, merged, financial, entries, payments, originItems, oldOpen, newUsd, fingerprint, reopening, restoring, settling, autoPayment,
    summary: { oldTotal: bill.total, newTotal: total, oldCurrency: bill.currency, newCurrency: merged.currency,
      oldUsd: bill.totalUsd, newUsd, settledUsd: bill.totalUsd - oldOpen, oldOpen,
      newOpen: autoPayment ? 0 : oldOpen + newUsd - bill.totalUsd + (reopening?.amount || 0) - (restoring?.amount || 0) - settlementAdjustmentUsd, costDelta: newUsd - bill.totalUsd, day,
      ...(autoPayment && { autoPayment: { number: autoPayment.number, oldAmount: autoPayment.oldAmount, newAmount: autoPayment.newAmount,
        oldDay: autoPayment.oldDay, newDay: autoPayment.newDay, currency: autoPayment.currency } }),
      // Paid when it was entered: the page offers to keep that payment (default) or correct it too
      ...(spot && { spotPayment: { number: spot.number, amount: Number(spot.amount), currency: spot.currency, day: spot.day } }), paidOnSpot,
      historicalPayment, removedSettlementUsd: reopening?.amount || 0, restoredSettlementUsd: restoring?.amount || 0, settlementAdjustmentUsd,
      remainingSettlementUsd: bill.totalUsd - oldOpen - (reopening?.amount || 0) + (restoring?.amount || 0) + settlementAdjustmentUsd,
      settlementCounterpart: settling ? settling.opening.name : reopening?.counterpart.name, settlementCorrectionDay,
      settlementFromOpening: !!reopening?.closure, cashChangeUsd: 0 } };
}

async function preview(id, input) {
  const prepared = await prepare(id, input);
  const duplicates = await require('./costDuplicates').preview(prepared.merged, { excludeId: prepared.bill._id });
  return { ...prepared.summary, fingerprint: prepared.fingerprint, duplicates };
}

async function apply(id, input, { session, req }) {
  const settings = await lockPeriod(session);
  const prepared = await prepare(id, input, { session, settings });
  if (!input.fingerprint || input.fingerprint !== prepared.fingerprint) throw new ErrorHandler(409, 'تغيّرت بيانات المعاينة أو السداد؛ راجع أثر التعديل مجددًا');
  const { bill: before, merged, financial } = prepared;
  await require('./costDuplicates').assertNoDuplicate({ ...merged,
    duplicateDecision: input.duplicateDecision, duplicateReason: input.duplicateReason, duplicateFingerprint: input.duplicateFingerprint,
  }, { session, excludeId: before._id });
  // The existing audited correction handles vendor balances, linked payments and
  // descriptions without touching cash. Its source-scoped entries remain cancellable.
  const details = await require('./billDetailsEdit').edit(id, { vendorId: merged.vendorId, vendorRef: merged.vendorRef,
    note: merged.note, reason: input.reason, updatedAt: input.updatedAt,
    ...(merged.lines.length === before.lines.length && merged.lines.every(line => line._id) ? {
      descriptions: merged.lines.map(line => ({ id: line._id, description: line.description })) } : {}),
  }, { session, req });
  if (prepared.restoring) {
    const { payment, correction, amount } = prepared.restoring;
    // Undo the earlier correction line for line: the assumed payment counts again, no cash moves
    const reversal = await require('./ledger').reverseEntry(correction._id, { session, user: req.user,
      eventType: 'HISTORICAL_PAYMENT_RESTORE', reason: `استرجاع السداد التاريخي: ${input.reason}` });
    const restored = await SupplierPayment.findOneAndUpdate({ _id: payment._id, status: 'canceled', reversalEntryId: correction._id },
      { $set: { status: 'posted' }, $unset: { canceledAt: 1, canceledBy: 1, cancelReason: 1, reversalEntryId: 1 } }, { session, new: true });
    if (!restored) throw new ErrorHandler(409, 'تغيّر السداد التاريخي؛ أعد المعاينة');
    await SupplierBill.updateOne({ _id: before._id }, { $set: { paymentId: payment._id, paidImmediatelyFrom: payment.fromAccountId } }, { session });
    await logAudit({ req, action: 'bill.historicalPayment.restore', model: 'AccountingSupplierPayment', docId: payment._id,
      before: payment, after: { document: restored.toObject(), restoreEntryId: reversal._id, amountUsd: amount, reason: input.reason } }, session);
  }
  if (!financial) {
    if (prepared.restoring && await payables.apBalance(payables.billKey(before._id), session) !== prepared.summary.newOpen) {
      throw fail('تغيّر الأثر المحاسبي عن المعاينة؛ لم يُحفظ التعديل');
    }
    return { ...details, preview: prepared.summary };
  }
  const current = await SupplierBill.findById(id).session(session);
  if (prepared.reopening) {
    const { payment, baseAmount: amount, counterpart, adjustments } = prepared.reopening;
    // Earlier "close at the new value" adjustments are undone on their own account first
    for (const adjustment of adjustments) {
      await require('./ledger').reverseEntry(adjustment._id, { session, user: req.user, reason: `تحويل الفاتورة إلى غير مدفوعة: ${input.reason}` });
    }
    // A payment restored earlier keeps its old (reversed) correction; a new one needs its own key
    const earlier = await JournalEntry.countDocuments({ eventType: 'HISTORICAL_PAYMENT_REOPEN', 'source.id': payment._id }).session(session);
    // SUSPENSE_CLOSE already transferred old suspense to opening equity. Correct
    // that equity directly; neither reopen suspense nor refund a real cash box.
    const correction = await require('./ledger').postEntry({
      eventType: 'HISTORICAL_PAYMENT_REOPEN', eventKey: `HISTORICAL_PAYMENT_REOPEN:${payment._id}${earlier ? `:${earlier + 1}` : ''}`,
      date: prepared.summary.settlementCorrectionDay, description: `تصحيح سداد تاريخي مفترض للفاتورة ${current.number}: ${input.reason}`,
      source: { model: 'AccountingSupplierPayment', id: payment._id },
      lines: [
        { accountId: current.payableAccountId, credit: amount, vendorId: current.vendorId, apKey: payables.billKey(current._id) },
        { accountId: counterpart._id, debit: amount },
      ],
    }, { session, user: req.user });
    const canceled = await SupplierPayment.findOneAndUpdate({ _id: payment._id, status: 'posted' },
      { $set: { status: 'canceled', canceledAt: new Date(), canceledBy: req.user._id,
        cancelReason: `تصحيح السداد التاريخي المفترض: ${input.reason}`, reversalEntryId: correction._id } }, { session, new: true });
    if (!canceled) throw new ErrorHandler(409, 'تغيّر السداد التاريخي؛ أعد المعاينة');
    current.paymentId = undefined;
    current.paidImmediatelyFrom = undefined;
    await logAudit({ req, action: 'bill.historicalPayment.reopen', model: 'AccountingSupplierPayment', docId: payment._id,
      before: payment, after: { document: canceled.toObject(), correctionEntryId: correction._id,
        counterpartId: counterpart._id, closureId: prepared.reopening.closure?._id, reason: input.reason } }, session);
  }
  for (const origin of prepared.originItems) {
    const order = await Order.findById(origin.orderId).session(session);
    const item = order?.purchaseItems.id(origin.before._id);
    if (!item) throw fail('تغيّرت مشتريات الطلبية؛ أعد المعاينة');
    Object.assign(item, { description: origin.after.description, unitPrice: origin.after.unitPrice, currency: origin.after.currency, date: origin.after.date });
    await order.save({ session });
    await logAudit({ req, action: 'bill.edit.purchaseItem', model: 'Order', docId: order._id,
      before: origin.before, after: { item: item.toObject(), billId: current._id, reason: input.reason } }, session);
  }
  let embeddedPaidUsd;
  if (before.paidBeforeCount) {
    const opening = await resolveAccount('opening_balance');
    const source = await JournalEntry.find({ 'source.model': 'AccountingSupplierBill', 'source.id': current._id }).session(session).lean();
    embeddedPaidUsd = source.flatMap(entry => entry.lines).filter(line => String(line.accountId) === String(opening._id))
      .reduce((sum, line) => sum + line.credit - line.debit, 0);
  }
  const batch = crypto.randomUUID();
  // The automatic payment goes first, so the bill is reposted unpaid and paid again below
  if (prepared.autoPayment) {
    await require('./cancel').cancelDocument('AccountingSupplierPayment', prepared.autoPayment._id, { session, req, cascaded: true,
      reason: `تصحيح الفاتورة ${current.number}: ${input.reason}` });
  }
  await reverseSourceEntries('AccountingSupplierBill', current._id, { session, user: req.user, reason: `تعديل ${current.number}: ${input.reason}` });
  Object.assign(current, { day: merged.day, currency: merged.currency, rate: merged.rate, lines: merged.lines });
  await payables.postBill(current, { session, user: req.user, sync: { defer: true }, embeddedPaidUsd,
    correctionKey: `BILL_EDIT:${current._id}:${batch}` });
  // Recalculate both previous and new destinations when a line moves between trips/orders.
  await payables.syncBillTargets({ lines: [...before.lines, ...current.lines] }, { session, user: req.user });
  if (prepared.autoPayment) {
    const { fromAccountId, employeeId, number } = prepared.autoPayment;
    const payment = await payables.createPayment({ vendorId: current.vendorId, day: current.day, fromAccountId, employeeId,
      amount: current.total, rate: current.rate, allocations: [{ billId: current._id, amountUsd: current.totalUsd }], autoFromBillId: current._id,
      note: `دفع فوري للفاتورة ${current.number} (مصحح بدل ${number})`, idempotencyKey: `BILL_EDIT_PAY:${current._id}:${batch}` },
    { session, user: req.user, requireCurrency: current.currency });
    current.paymentId = payment._id;
    current.paidImmediatelyFrom = fromAccountId;
    await current.save({ session });
  }
  if (prepared.settling) {
    const { payment, adjustUsd, opening } = prepared.settling;
    const ap = { accountId: current.payableAccountId, vendorId: current.vendorId, apKey: payables.billKey(current._id) };
    const adjustment = await require('./ledger').postEntry({
      eventType: 'HISTORICAL_PAYMENT_ADJUST', eventKey: `HISTORICAL_PAYMENT_ADJUST:${payment._id}:${batch}`,
      date: prepared.summary.settlementCorrectionDay, description: `تسوية السداد التاريخي للفاتورة ${current.number} على قيمتها المصححة: ${input.reason}`,
      source: { model: 'AccountingSupplierPayment', id: payment._id },
      lines: adjustUsd > 0
        ? [{ ...ap, debit: adjustUsd }, { accountId: opening._id, credit: adjustUsd }]
        : [{ ...ap, credit: -adjustUsd }, { accountId: opening._id, debit: -adjustUsd }],
    }, { session, user: req.user });
    await logAudit({ req, action: 'bill.historicalPayment.settle', model: 'AccountingSupplierPayment', docId: payment._id,
      before: payment, after: { adjustmentEntryId: adjustment._id, adjustUsd, openingAccountId: opening._id, reason: input.reason } }, session);
  }
  const open = await payables.apBalance(payables.billKey(current._id), session);
  if (current.totalUsd !== prepared.newUsd || open !== prepared.summary.newOpen) throw fail('تغيّر الأثر المحاسبي عن المعاينة؛ لم يُحفظ التعديل');
  await logAudit({ req, action: 'bill.financial.edit', model: 'AccountingSupplierBill', docId: current._id,
    before, after: { document: current.toObject(), reason: input.reason, preview: prepared.summary, batch } }, session);
  return { bill: current, preview: prepared.summary };
}

module.exports = { preview, apply, restorableHistoricalPayment };
