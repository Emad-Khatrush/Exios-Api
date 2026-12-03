const mongoose = require('mongoose');
const { Account, JournalEntry } = require('../../models');
const { BankStatementLine, SupplierBill, CustomerRefund, SupplierReceipt } = require('../../models/documents');
const Order = require('../../../models/order');
const { getConfig } = require('../config');
const { isDay } = require('../dates');
const { fail, currencyOf, RateBook } = require('./common');
const { originalOf } = require('./bankAmounts');
const payables = require('./payables');
const { logAudit } = require('../audit');
const { assertDirection, assertMerchant } = require('./bankMatchValidation');

// A purchase returned before it was paid in the books (owner 2026-12-03, BILL/2026/0194 + CN/2026/0001):
// the bill is fully credited and nothing is owed either way, yet on the card the purchase went out
// and the refund came back. The pair is the bill's own credit (not yet used by another line) and the
// card's unmatched outgoing line of the same amount, no later than the refund and within 60 days.
async function returnedPair(bill, line, originalAmount, session) {
  if (!line?._id || !line.accountId || !(line.amount > 0)) return null;
  const credits = await SupplierBill.find({ originalBillId: bill._id, isCreditNote: true, status: 'posted', currency: bill.currency, day: { $lte: line.day } }).session(session || null).lean();
  const credited = credits.reduce((sum, c) => sum + Number(c.total || 0), 0);
  const credit = credits.find(c => Math.abs(Number(c.total) - originalAmount) < 0.0005);
  // Only a full return of an unpaid bill: the bill and its credits cancel, nothing paid or received
  if (!credit || Math.abs(credited - Number(bill.total)) >= 0.0005 || Math.abs(Number(bill.total) - originalAmount) >= 0.0005) return null;
  if (await payables.apBalance(payables.billKey(bill._id), session) !== 0) return null;
  if (await BankStatementLine.exists({ creditNoteId: credit._id, lineStatus: { $ne: 'unmatched' } }).session(session || null)) return null;
  const outs = await BankStatementLine.find({ accountId: line.accountId, lineStatus: 'unmatched', amount: -line.amount, _id: { $ne: line._id },
    day: { $gte: require('../dates').addDays(line.day, -60), $lte: line.day }, duplicateReviewPending: { $ne: true }, purchaseReviewPending: { $ne: true } })
    .sort({ day: -1, _id: 1 }).session(session || null).lean();
  const out = outs.find(o => !o.originalCurrency || (o.originalCurrency === bill.currency && Math.abs(Number(o.originalAmount) - originalAmount) < 0.0005));
  return out ? { credit, out } : null;
}

// Shared reads for many refund lines of one account (the automatic proposals): the bills, refunds and
// credit notes are read once for the whole window, then each line is worked out in memory. On the live
// data ten refund lines took 37 s one by one (owner 2026-12-03, Albaraka card: «تعذر تحميل الاقتراحات»).
class RefundListCache {
  constructor({ from, to, lines = [] } = {}) { this.from = from; this.to = to; this.memo = new Map(); this.lines = new Map(lines.filter(l => l._id).map(l => [String(l._id), l])); }
  // The result is kept, never the query itself: a Mongoose query awaited twice would run twice (and fail)
  get(key, read) { if (!this.memo.has(key)) this.memo.set(key, Promise.resolve().then(read)); return this.memo.get(key); }
}
const inDays = (value, from, to) => (!from || value >= from) && (!to || value <= to);

async function list(input = {}) {
  // Only an internal cache object is honoured (never one parsed from a request)
  const cache = input.cache instanceof RefundListCache ? input.cache : null;
  const read = (key, fn) => (cache ? cache.get(key, fn) : fn());
  if (!mongoose.isValidObjectId(input.accountId)) throw fail('اختر الحساب');
  const bank = await read(`bank:${input.accountId}`, () => Account.findById(input.accountId).lean());
  if (!bank?.isCash || !bank.isActive) throw fail('اختر حساب البنك');
  // Lines the caller has just read (suggestions) are not read again, one by one
  const stored = input.lineId && mongoose.isValidObjectId(input.lineId)
    ? cache?.lines.get(String(input.lineId)) || await BankStatementLine.findById(input.lineId).lean() : null;
  if (input.lineId && !stored) throw fail('سطر الكشف غير موجود');
  const line = stored || { ...input, amount: Math.round(Number(input.statementAmount ?? input.paid ?? 0) * 10 ** ((await getConfig()).currencies.get(bank.currency)?.decimals ?? 2)) };
  assertDirection(line, true, { preview: true });
  if (line?.accountId && String(line.accountId) !== String(bank._id)) throw fail('سطر الكشف من حساب آخر');
  if ((input.from && !isDay(input.from)) || (input.to && !isDay(input.to)) || (input.from && input.to && input.from > input.to)) throw fail('فترة البحث غير صالحة');
  const { currencies } = await getConfig();
  const decimals = currencies.get(bank.currency)?.decimals ?? 2;
  const original = originalOf({ ...line, amount: line?.amount ?? Math.round(Number(input.paid || 0) * 10 ** decimals) }, bank.currency, decimals);
  const day = { ...(input.from && { $gte: input.from }), ...(input.to && { $lte: input.to }) };
  // A generic vendor (historical purchases) cannot conflict with the merchant the statement names
  const generic = new Set((await read('generic', () => require('../../models/documents').Vendor.find({ seedKey: { $in: require('./bankMatchValidation').GENERIC_VENDORS } }).distinct('_id'))).map(String));
  if (input.partnerId && !mongoose.isValidObjectId(input.partnerId)) throw fail('العميل غير صالح');
  const customerOrders = input.partnerId ? await Order.distinct('_id', { user: input.partnerId }) : null;
  // The automatic proposal (`all`) needs only bills that can hold this refund: the line's own original
  // currency and at least its amount (a smaller bill can neither be refunded by it nor carry its credit).
  // Without this the 180 days hold over 1000 bills on the live data: the list was cut short and slow.
  const knownOriginal = !!line?.originalCurrency || original.currency !== bank.currency;
  // The picker's default view (matchable only) can never show those either; «all» keeps every bill
  // The automatic proposal takes only a bill in the line's own currency at its amount, so a line
  // imported without its original currency is scoped (and shared) the same way: by the bank's currency
  // (Kuveyt card 2026-12-03: 43 such lines each read 180 days of bills in every currency, H12)
  const proposalScope = (input.all === true || (input.status !== 'all' && knownOriginal)) && original.amount > 0
    ? { currency: original.currency, total: { $gte: original.amount - 0.0005 } } : {};
  // Only the fields a candidate row reads (the live database is read slowly: every byte counts)
  const billQuery = (filter, limit) => SupplierBill.find({ status: 'posted', isCreditNote: { $ne: true }, ...filter })
    .select('number day total currency vendorId status lines._id lines.description lines.amount lines.target lines.orderId')
    .sort({ day: -1 }).limit(limit).populate('vendorId', 'name').populate('lines.orderId', 'orderId').lean();
  // With the shared cache: every bill of the currency in the whole window once, then this line's slice
  const shared = cache && proposalScope.currency && !customerOrders;
  const bills = shared
    ? (await read(`bills:${proposalScope.currency}`, () => billQuery({ currency: proposalScope.currency,
      ...((cache.from || cache.to) && { day: { ...(cache.from && { $gte: cache.from }), ...(cache.to && { $lte: cache.to }) } }) }, 20000)))
      .filter(b => Number(b.total) >= original.amount - 0.0005 && inDays(b.day, input.from, input.to)).slice(0, 1001)
    : await billQuery({ ...proposalScope, ...(customerOrders && { 'lines.orderId': { $in: customerOrders } }), ...(Object.keys(day).length ? { day } : {}) }, 1001);
  const merchant = (await read('merchant', () => require('./bankMerchants').matcher(bank._id)))(line || {});
  const refunds = cache && !input.partnerId
    ? (await read('refunds', () => CustomerRefund.find({ status: 'posted', accountId: bank._id }).populate('orderId', 'orderId').lean())).filter(r => inDays(r.day, input.from, input.to))
    : await CustomerRefund.find({ status: 'posted', accountId: bank._id, ...(input.partnerId && { partnerId: input.partnerId }), ...(Object.keys(day).length ? { day } : {}) }).populate('orderId', 'orderId').lean();
  // Credits and order refunds of the bills: for the cached set, read once for all its bills
  const billSet = shared ? await read(`bills:${proposalScope.currency}`, () => null) : bills;
  const credits = await (shared ? fn => read(`credits:${proposalScope.currency}`, fn) : fn => fn())(() => SupplierBill.find({ status: 'posted', isCreditNote: true, originalBillId: { $in: billSet.map(b => b._id) } }).lean());
  const postedRefunds = await (shared ? fn => read(`postedRefunds:${proposalScope.currency}`, fn) : fn => fn())(() => CustomerRefund.find({ status: 'posted', $or: [{ billId: { $in: billSet.map(b => b._id) } }, { orderId: { $in: billSet.flatMap(b => b.lines.map(l => l.orderId?._id).filter(Boolean)) } }] }).lean());
  const groupBy = (rows, key) => { const map = new Map(); for (const row of rows) { const k = String(row[key]); if (!map.has(k)) map.set(k, []); map.get(k).push(row); } return map; };
  const refundsByBill = groupBy(postedRefunds.filter(r => r.billId), 'billId');
  const creditsByBill = groupBy(credits, 'originalBillId');
  const used = new Set((await read('used', () => BankStatementLine.distinct('customerRefundId', { lineStatus: { $in: ['created_entry', 'matched'] } }))).filter(Boolean).map(String));
  const refundBills = cache && !input.partnerId
    ? await read('refundBills', async () => SupplierBill.find({ _id: { $in: (await cache.get('refunds', () => null)).map(r => r.billId).filter(Boolean) } }).select('vendorId').lean())
    : await SupplierBill.find({ _id: { $in: refunds.map(r => r.billId).filter(Boolean) } }).select('vendorId').lean();
  const rows = refunds.map(r => {
    const originalBill = refundBills.find(b => String(b._id) === String(r.billId));
    const merchantMismatch = !!merchant && !!originalBill && !generic.has(String(originalBill.vendorId)) && String(merchant.vendorId) !== String(originalBill.vendorId);
    return { _id: `refund:${r._id}`, kind: 'existing_refund', refundId: r._id, source: 'order', number: r.number, day: r.day,
    amount: r.originalAmount || r.usd / 100, currency: r.originalCurrency || 'USD', nativeKnown: !!r.originalCurrency, vendorName: 'ريفاند مسجل على الطلبية', description: r.note,
    orders: r.orderId ? [{ _id: r.orderId._id, number: r.orderId.orderId }] : [], status: 'recorded_refund',
    merchantMismatch, merchantMatch: !!merchant && !!originalBill && !merchantMismatch, statementVendorName: merchant?.vendorName,
    matchProblems: merchantMismatch ? ['المورد مختلف عن تاجر الكشف'] : [],
    bankAmount: r.amount, bankCurrency: r.currency, valuationUsd: r.usd / 100, walletUsd: (r.legacyWalletUsd || r.walletUsd) / 100, legacyWalletStatementId: r.legacyWalletStatementId, canMatch: !used.has(String(r._id)) && (!(line?.amount || input.paid) || Math.round(r.amount * 10 ** decimals) === (line?.amount || Math.round(Number(input.paid) * 10 ** decimals))),
  }; });
  for (const bill of bills.slice(0, 1000)) {
    const refunded = refundsByBill.get(String(bill._id)) || [];
    const billCredits = creditsByBill.get(String(bill._id)) || [];
    const remaining = Math.max(0, Number(bill.total) - billCredits.reduce((s, c) => s + Number(c.total), 0)
      - refunded.reduce((s, r) => s + (r.originalCurrency === bill.currency ? Number(r.originalAmount || 0) : 0), 0));
    const orders = bill.lines.filter(l => l.orderId).map(l => ({ _id: l.orderId._id, number: l.orderId.orderId, description: l.description }));
    const merchantMismatch = !!merchant && !generic.has(String(bill.vendorId?._id)) && String(merchant.vendorId) !== String(bill.vendorId?._id);
    const known = !!line?.originalCurrency || original.currency !== bank.currency;
    const currencyMismatch = known && bill.currency !== original.currency;
    const excessive = known && original.amount > remaining + 0.0005;
    const unreceivedExactCredit = known && original.currency === bill.currency
      && billCredits.some(c => c.currency === bill.currency && c.day <= line.day && Math.abs(Number(c.total) - Number(original.amount)) < 0.0005)
      && await payables.apBalance(payables.billKey(bill._id)) < 0;
    // Checked only for a bill its credit notes return in full, at the refund's amount (credits already loaded)
    const fullyReturned = Math.abs(billCredits.reduce((s, c) => s + Number(c.total), 0) - Number(bill.total)) < 0.0005
      && Math.abs(Number(bill.total) - Number(original.amount)) < 0.0005;
    const pair = !unreceivedExactCredit && fullyReturned && line?._id && known && original.currency === bill.currency
      ? await returnedPair(bill, line, Number(original.amount)) : null;
    rows.push({ _id: `bill:${bill._id}`, kind: 'bill', billId: bill._id, source: orders.length ? 'order' : 'direct', number: bill.number, day: bill.day,
      amount: bill.total, currency: bill.currency, vendorName: bill.vendorId?.name, vendorId: bill.vendorId?._id,
      merchantMatch: !!merchant && String(merchant.vendorId) === String(bill.vendorId?._id), description: bill.lines.map(l => l.description).join('، '), orders,
      merchantMismatch, statementVendorName: merchant?.vendorName,
      matchProblems: [...(merchantMismatch ? ['المورد مختلف عن تاجر الكشف'] : []), ...(currencyMismatch ? ['العملة الأصلية مختلفة'] : []), ...(excessive && !unreceivedExactCredit ? ['الاسترداد أكبر من المتبقي'] : []), ...(line.day && bill.day > line.day ? ['الفاتورة بعد الاسترداد'] : [])],
      status: unreceivedExactCredit ? 'recorded_credit' : 'refundable', refundableAmount: remaining, hasUnreceivedCredit: unreceivedExactCredit,
      canMatch: !currencyMismatch && (!excessive || unreceivedExactCredit) && (!line.day || bill.day <= line.day) && (remaining > 0 || unreceivedExactCredit) && bill.lines.every(l => ['order', 'expense', 'trip', 'customs'].includes(l.target)),
      refundLines: bill.lines.map(l => ({ _id: l._id, amount: l.amount, description: l.description, orderId: l.orderId?._id, orderNumber: l.orderId?.orderId, target: l.target })),
      // Returned before it was paid: offered with the card's purchase line it closes against
      ...(pair && { status: 'returned_purchase', returnedPurchase: true, pairLineId: pair.out._id, pairLineDay: pair.out.day, creditNumber: pair.credit.number,
        canMatch: !currencyMismatch && !merchantMismatch, matchProblems: merchantMismatch ? ['المورد مختلف عن تاجر الكشف'] : [] }),
    });
  }
  const query = String(input.q || '').trim().toLowerCase();
  const filtered = rows.filter(r => (!input.source || input.source === 'all' || input.source === r.source) && (input.status === 'all' || r.canMatch)
    && (!query || [r.number, r.vendorName, r.description, ...r.orders.map(o => o.number)].join(' ').toLowerCase().includes(query)))
    .sort((a, b) => Number(!!input.suggestedRefundId && String(b.refundId) === String(input.suggestedRefundId)) - Number(!!input.suggestedRefundId && String(a.refundId) === String(input.suggestedRefundId))
      || Number(!!input.suggestedBillId && String(b.billId) === String(input.suggestedBillId)) - Number(!!input.suggestedBillId && String(a.billId) === String(input.suggestedBillId))
      || Number(b.kind === 'existing_refund') - Number(a.kind === 'existing_refund') || Number(!!b.merchantMatch) - Number(!!a.merchantMatch)
      || Number(b.currency === original.currency) - Number(a.currency === original.currency) || b.day.localeCompare(a.day));
  // `all`: the whole candidate set at once (the automatic proposal must weigh every candidate)
  const pageSize = input.all === true ? Math.max(1, filtered.length) : 30;
  const page = input.all === true ? 1 : Math.max(1, parseInt(input.page, 10) || 1);
  return { results: filtered.slice((page - 1) * pageSize, page * pageSize), total: filtered.length, page, pageSize, truncated: bills.length > 1000,
    original: { ...original, known: !!line?.originalCurrency || original.currency !== bank.currency } };
}

async function match(id, input, { session, req }) {
  if (input.kind === 'legacy_wallet_link') return require('./bankWalletRefundLink').link(id, input, { session, req });
  let line = await BankStatementLine.findById(id).session(session);
  if (!line || line.lineStatus !== 'unmatched' || line.amount <= 0) throw fail('اختر سطر مبلغ مرتجع موجب وغير مطابق');
  if (line.sourceProvider === 'alipay' && line.walletImpact === 'unknown' && input.confirmWalletImpact === true) {
    const confirmed = await BankStatementLine.updateOne({ _id: id, lineStatus: 'unmatched', walletImpact: 'unknown' },
      { $set: { walletImpact: 'confirmed' } }, { session });
    if (confirmed.modifiedCount !== 1) throw fail('تغيرت حركة الكشف؛ حدّث الصفحة قبل الاعتماد');
    await logAudit({ req, action: 'bank.confirmWalletReceipt', model: 'AccountingBankStatementLine', docId: id,
      before: { walletImpact: 'unknown' }, after: { walletImpact: 'confirmed', reason: 'أكد المستخدم وصول الاسترداد إلى رصيد Alipay عند المطابقة' } }, session);
    line = await BankStatementLine.findById(id).session(session);
  }
  const bank = await Account.findById(line.accountId).session(session).lean();
  if (require('./bankTransferHints').describe(line, bank, [...(await require('../config').getConfig()).accountsById.values()])?.semanticTransfer)
    throw fail('هذه حركة تحويل أو إيداع؛ ليست استرداد مشتريات');
  assertDirection(line, true);
  const { currencies } = await getConfig();
  const decimals = currencies.get(bank.currency)?.decimals ?? 2;
  const amount = line.amount / 10 ** decimals;
  const services = require('./bank');
  if (input.kind === 'existing_refund') {
    const refund = mongoose.isValidObjectId(input.refundId) && await CustomerRefund.findById(input.refundId).session(session).lean();
    if (!refund || refund.status !== 'posted' || String(refund.accountId) !== String(bank._id) || Math.round(refund.amount * 10 ** decimals) !== line.amount) throw fail('الريفاند المسجل لا يطابق الحساب والمبلغ في الكشف');
    if (input.legacyWalletStatementId || input.autoLinkLegacyRefund) {
      await require('./customerRefund').createCustomerRefund({ ...input, existingRefundId: refund._id, orderId: refund.orderId, day: line.day }, { session, req });
    }
    if (refund.billId) {
      const originalBill = await SupplierBill.findById(refund.billId).session(session).lean();
      if (originalBill) await assertMerchant(line, bank, originalBill.vendorId, session, { confirmed: input.confirmMerchant === true, req });
    }
    if (Math.abs(Date.parse(refund.day) - Date.parse(line.day)) > 7 * 86400000 && !input.confirmDifference) throw fail('أكد اختلاف التاريخ');
    const movements = await services.unmatchedMovements(bank._id, { session });
    if (movements.some(m => String(m._id) === String(refund.entryId) && m.amount === line.amount)) await services.manualMatch(line._id, [refund.entryId], { session, req });
    else {
      if (!await require('./common').isBeforeCashCount(line.day)) throw fail('قيد الريفاند لا يحتوي حركة متاحة لهذا البنك');
      const claimed = await JournalEntry.updateOne({ _id: refund.entryId, status: 'posted', bankMatchedAccounts: { $ne: bank._id } }, { $addToSet: { bankMatchedAccounts: bank._id } }, { session });
      if (claimed.modifiedCount !== 1 || await BankStatementLine.exists({ _id: { $ne: line._id }, lineStatus: { $in: ['matched', 'created_entry'] },
        $or: [{ customerRefundId: refund._id }, { entryId: refund.entryId }, { matchedEntryIds: refund.entryId }] }).session(session)) throw fail('الريفاند مرتبط بكشف سابقاً');
      line.lineStatus = 'matched'; line.matchedEntryIds = [refund.entryId]; await line.save({ session });
      await require('./refundBankValuation').reconcile(refund._id, line, { session, req });
    }
    await BankStatementLine.updateOne({ _id: line._id }, { $set: { customerRefundId: refund._id, orderId: refund.orderId, movementKind: 'purchase_refund' } }, { session });
    if (refund.billId) {
      const originalBill = await SupplierBill.findById(refund.billId).session(session).lean();
      if (originalBill) await require('./bankMerchants').learn(line, originalBill.vendorId, null, session);
    }
    return { matched: true, refundId: refund._id };
  }
  const bill = mongoose.isValidObjectId(input.billId) && await SupplierBill.findById(input.billId).session(session).lean();
  if (!bill || bill.status !== 'posted' || bill.isCreditNote || bill.day > line.day) throw fail('اختر فاتورة أصلية مُرحلة بتاريخ يسبق الاسترداد');
  await assertMerchant(line, bank, bill.vendorId, session, { confirmed: input.confirmMerchant === true, req });
  await payables.lockBillAllocation(bill, session);
  const original = originalOf(line, bank.currency, decimals);
  const known = !!line.originalCurrency || original.currency !== bank.currency;
  const originalAmount = known ? original.amount : Number(input.refundOriginalAmount);
  if ((known && original.currency !== bill.currency) || !(originalAmount > 0)) throw fail('حدد مبلغ الاسترداد بعملة الفاتورة الأصلية المطابقة للكشف');
  // Returned before it was paid: close the refund and the card's purchase line together, no entry
  const pair = await returnedPair(bill, line, originalAmount, session);
  if (pair) {
    if (Number(input.walletUsd || 0)) throw fail('شراء أُعيد قبل سداده: لا شيء يُضاف لمحفظة العميل من هذا السطر');
    const note = `شراء مُعاد: ${bill.number} وإشعاره الدائن ${pair.credit.number}؛ الشراء ${pair.out.day} والاسترداد ${line.day} على البطاقة متقابلان بلا قيد`;
    const closed = await BankStatementLine.updateOne({ _id: pair.out._id, lineStatus: 'unmatched' },
      { $set: { lineStatus: 'ignored', coveredNote: note, billId: bill._id, creditNoteId: pair.credit._id, returnedPairLineId: line._id, movementKind: 'purchase' } }, { session });
    if (closed.modifiedCount !== 1) throw fail('تغير سطر الشراء المقابل؛ حدّث الصفحة وأعد المحاولة');
    Object.assign(line, { lineStatus: 'ignored', coveredNote: note, billId: bill._id, creditNoteId: pair.credit._id, returnedPairLineId: pair.out._id, movementKind: 'purchase_refund',
      matchedOriginalAmount: originalAmount, matchedOriginalCurrency: bill.currency });
    await line.save({ session });
    await require('./bankMerchants').learn(line, bill.vendorId, null, session);
    await logAudit({ req, action: 'bank.returnedPurchase', model: 'AccountingBankStatementLine', docId: line._id,
      after: { billId: bill._id, creditNoteId: pair.credit._id, pairLineId: pair.out._id } }, session);
    return line;
  }
  const selected = bill.lines.length === 1 ? bill.lines[0] : bill.lines.find(l => String(l._id) === String(input.billLineId));
  if (!selected || !['order', 'expense', 'trip', 'customs'].includes(selected.target)) throw fail('اختر بند الفاتورة الذي أُعيدت قيمته');
  const priorCredits = await SupplierBill.find({ originalBillId: bill._id, isCreditNote: true, status: 'posted' }).session(session).lean();
  const priorRefunds = await CustomerRefund.find({ billId: bill._id, status: 'posted' }).session(session).lean();
  // A credit already recorded on the bill and not yet received (the supplier owes it back) is what
  // this money is, for an order's bill too: receive it, never lower the cost a second time
  const unreceivedCredits = await payables.apBalance(payables.billKey(bill._id), session) < 0
    ? priorCredits.filter(c => c.currency === bill.currency && Math.abs(Number(c.total) - originalAmount) < 0.0005 && c.day <= line.day) : [];
  if (unreceivedCredits.length > 1) throw fail('يوجد أكثر من إشعار دائن بنفس القيمة؛ راجع استلام المورد قبل المطابقة');
  const existingCredit = unreceivedCredits[0];
  const selectedReturned = priorRefunds.filter(r => !r.billLineId || String(r.billLineId) === String(selected._id)).reduce((sum, r) => sum + Number(r.originalAmount || 0), 0)
    + priorCredits.filter(c => (!existingCredit || String(c._id) !== String(existingCredit._id)) && (bill.lines.length === 1 || c.vendorRef === `BANK_RETURN_LINE:${selected._id}`)).reduce((sum, c) => sum + Number(c.total || 0), 0);
  const returned = priorCredits.filter(c => !existingCredit || String(c._id) !== String(existingCredit._id)).reduce((sum, note) => sum + Number(note.total || 0), 0) + priorRefunds.reduce((sum, r) => sum + Number(r.originalAmount || 0), 0);
  if (originalAmount > Number(selected.amount) - selectedReturned + 0.0005 || originalAmount > Number(bill.total) - returned + 0.0005) throw fail('الاسترداد أكبر من المتبقي من المشتريات الأصلية');
  const rates = new RateBook(session, { nearest: true });
  const usd = bank.currency === 'USD' ? amount : Number(line.settlementUsd) > 0 ? Number(line.settlementUsd)
    : known && original.currency === 'USD' ? originalAmount : (await rates.toUsd(line.amount, currencyOf(bank), line.day)) / 100;
  const key = `BANK_REFUND:${line._id}:${line.postingAttempt || 0}`;
  if (selected.target === 'order' && !existingCredit) {
    // The existing order refund already records BOTH the incoming money and cost reduction.
    // Reuse it, never add a supplier credit note on top of it.
    const existing = await CustomerRefund.find({ orderId: selected.orderId, accountId: bank._id, status: 'posted', amount,
      day: { $gte: require('../dates').addDays(line.day, -7), $lte: require('../dates').addDays(line.day, 7) } }).session(session).lean();
    if (existing.length) throw fail('يوجد ريفاند مسجل بنفس المبلغ على الطلبية؛ اختره من القائمة لمطابقته دون تكرار');
    const refund = await require('./customerRefund').createCustomerRefund({ orderId: selected.orderId, accountId: bank._id, day: line.day,
      amount, usdValue: usd, walletUsd: Number(input.walletUsd || 0), idempotencyKey: key, note: line.description,
      legacyWalletStatementId: input.legacyWalletStatementId, confirmLegacyRefund: input.confirmLegacyRefund,
      autoLinkLegacyRefund: input.autoLinkLegacyRefund, confirmNewWalletRefund: input.confirmNewWalletRefund,
      bankLineId: line._id, billId: bill._id, originalAmount, originalCurrency: bill.currency, billLineId: selected._id }, { session, req });
    Object.assign(line, { lineStatus: 'created_entry', entryId: refund.entryId, customerRefundId: refund._id, billId: bill._id, orderId: selected.orderId,
      originalAmount: line.originalAmount, matchedOriginalAmount: originalAmount, matchedOriginalCurrency: bill.currency,
      movementKind: 'purchase_refund', valuationUsd: usd, crossRate: amount / originalAmount, rateBaseCurrency: bill.currency, rateQuoteCurrency: bank.currency });
  } else {
    if (Number(input.walletUsd || 0)) throw fail('الإضافة لمحفظة العميل تكون لاسترداد مرتبط بطلبية');
    if (await payables.apBalance(payables.billKey(bill._id), session) > 0) throw fail('الفاتورة غير مسددة بالكامل؛ راجع ذمة المورد قبل تسجيل استرداد نقدي');
    const bookUsd = Math.round(Number(selected.usd) * originalAmount / Number(selected.amount));
    if (!(bookUsd > 0)) throw fail('تعذر حساب القيمة الأصلية للاسترداد');
    const credit = existingCredit || await payables.createBill({ vendorId: bill.vendorId, originalBillId: bill._id, isCreditNote: true, day: line.day,
      vendorRef: `BANK_RETURN_LINE:${selected._id}`,
      currency: bill.currency, ...(bill.currency !== 'USD' && { rate: originalAmount / (bookUsd / 100) }), idempotencyKey: `${key}:CREDIT`,
      lines: [{ ...selected, _id: undefined, amount: originalAmount, description: `استرداد ${selected.description}` }], note: line.description }, { session, req });
    const receipt = await payables.createReceipt({ vendorId: bill.vendorId, toAccountId: bank._id, day: line.day, amount,
      ...(bank.currency !== 'USD' && { rate: amount / usd }), allocations: [{ billId: bill._id, amountUsd: credit.totalUsd }],
      differenceTo: 'exchange', idempotencyKey: `${key}:RECEIPT`, note: line.description }, { session, req });
    Object.assign(line, { lineStatus: 'created_entry', entryId: receipt.entryId, receiptId: receipt._id, creditNoteId: credit._id, refundCreditCreated: !existingCredit,
      billId: bill._id, billCreatedFromStatement: false, movementKind: 'purchase_refund', matchedOriginalAmount: originalAmount, matchedOriginalCurrency: bill.currency,
      valuationUsd: usd, crossRate: amount / originalAmount, rateBaseCurrency: bill.currency, rateQuoteCurrency: bank.currency });
  }
  await rates.lock();
  await require('./bankMerchants').learn(line, bill.vendorId, selected.accountId, session);
  await line.save({ session });
  await logAudit({ req, action: 'bank.refund', model: 'AccountingBankStatementLine', docId: line._id, after: { billId: bill._id, refundId: line.customerRefundId, receiptId: line.receiptId } }, session);
  return line;
}
module.exports = { list, match, RefundListCache };
