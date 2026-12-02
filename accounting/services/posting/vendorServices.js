// A service done for a supplier (owner 2026-12-02): a transfer, a purchase, a clearance... anything
// we do for him and are paid for from the money he handed us first («استلام من مورد»: it waits on
// his balance with us, the advance key). This document:
//   Dr the supplier's payable, advance key        paid out + fee (dollars)
//      Cr the bank that paid out for him            what was paid out (optional: a fee-only service)
//      Cr the revenue account chosen (bank office)  our fee (default: Service sales revenue)
// and, when the bank charged a fee on the payment, Dr bank fees / Cr that bank. What the supplier
// handed us beyond paid out + fee stays his balance with us; when he handed less (or nothing yet),
// the rest is what he owes us until his «استلام من مورد».
const { Vendor, SupplierService } = require('../../models/documents');
const { Account } = require('../../models');
const { postEntry } = require('../ledger');
const { isDay } = require('../dates');
const { logAudit } = require('../audit');
const { getConfig } = require('../config');
const {
  fail, currencyOf, getAccount, toCurrencyMinor, RateBook, valueOut, moneyLine, nextDocNumber, findExisting, resolveAccount,
} = require('./common');
const { advanceKey, payableAccountFor } = require('./payables');

const cents = (value) => Math.round(Number(value) * 100);

// The fee's revenue account: the one chosen when it is a working income account, else Service sales
async function revenueAccount(id, session) {
  if (!id) return resolveAccount('revenue_services');
  const account = await Account.findById(id).session(session || null).lean();
  if (!account || account.type !== 'income' || account.isGroup || account.isActive === false) throw fail('اختر حساب إيراد للأجرة');
  return account;
}

async function createService(input, { session, req, user }) {
  const existing = await findExisting(SupplierService, input.idempotencyKey, session);
  if (existing) return existing;
  const actor = user || req?.user;
  if (!isDay(input.day)) throw fail('التاريخ غير صالح');
  const serviceName = String(input.serviceName || '').trim().slice(0, 120);
  if (!serviceName) throw fail('اكتب نوع الخدمة (مثلاً: حوالة، شراء، تخليص)');
  // Locks the supplier: two services at once cannot both spend the same balance
  const vendor = await Vendor.findOneAndUpdate({ _id: input.vendorId }, { $inc: { costPostingVersion: 1 } }, { new: true, session });
  if (!vendor) throw fail('اختر المورد');

  const paidOut = Number(input.amount) || 0;
  if (paidOut < 0) throw fail('المبلغ المدفوع لا يكون سالبًا');
  const from = paidOut > 0 || Number(input.bankFee) > 0 ? await getAccount(input.fromAccountId, 'الحساب الذي دفع') : null;
  if (from && !from.isCash) throw fail('المبلغ يُدفع من خزينة أو بنك');
  const currency = from ? currencyOf(from) : 'USD';
  const minor = paidOut > 0 ? await toCurrencyMinor(paidOut, currency) : 0;
  const commissionUsd = cents(input.commission || 0);
  if (!Number.isFinite(commissionUsd) || commissionUsd < 0) throw fail('الأجرة لا تكون سالبة');
  const feeMinor = from && Number(input.bankFee) > 0 ? await toCurrencyMinor(input.bankFee, currency) : 0;

  const rates = new RateBook(session);
  const paidUsd = minor ? await valueOut(from, minor, { day: input.day, docRate: input.rate, rates }) : 0;
  const feeUsd = feeMinor ? await valueOut(from, feeMinor, { day: input.day, docRate: input.rate, rates }) : 0;
  const taken = paidUsd + commissionUsd;
  if (!(taken > 0)) throw fail('لا مبلغ مدفوع ولا أجرة: لا شيء يُسجَّل');

  // More than he handed us (or nothing yet): the rest is owed by the supplier on the same key, and
  // his later «استلام من مورد» settles it (owner 2026-12-02: the service may come first)

  const { settings } = await getConfig();
  const office = from?.office || settings.defaultOffice;
  const revenue = await revenueAccount(input.revenueAccountId, session);
  const payable = await payableAccountFor(vendor);
  const lines = [{ accountId: payable._id, debit: taken, vendorId: vendor._id, apKey: advanceKey(vendor._id), label: `${serviceName} لحساب ${vendor.name}` }];
  if (minor) lines.push(moneyLine(from, 'credit', minor, paidUsd, { label: `${serviceName} لحساب المورد ${vendor.name}` }));
  if (commissionUsd) lines.push({ accountId: revenue._id, credit: commissionUsd, office, label: `أجرة ${serviceName} - ${vendor.name}` });
  if (feeMinor) {
    lines.push({ accountId: (await resolveAccount('bank_fees'))._id, debit: feeUsd, office, label: `عمولة البنك على ${serviceName} - ${vendor.name}` });
    lines.push(moneyLine(from, 'credit', feeMinor, feeUsd, { label: `عمولة البنك على ${serviceName} - ${vendor.name}` }));
  }

  const [doc] = await SupplierService.create([{
    vendorId: vendor._id, day: input.day, serviceName, revenueAccountId: revenue._id, fromAccountId: from?._id, currency, amount: paidOut,
    bankFee: feeMinor ? Number(input.bankFee) : 0, rate: input.rate, commissionUsd, transferUsd: paidUsd, bankFeeUsd: feeUsd,
    note: input.note, attachments: input.attachments, idempotencyKey: input.idempotencyKey,
    createdBy: actor?._id, status: 'posted', number: await nextDocNumber('SRV', input.day, session),
  }], { session });
  const entry = await postEntry({
    eventType: 'VENDOR_SERVICE', eventKey: `VENDOR_SERVICE:${doc._id}`, date: input.day,
    description: `خدمة ${doc.number} (${serviceName}) لحساب ${vendor.name}`, source: { model: 'AccountingSupplierService', id: doc._id },
    fallbacks: rates.fallbacks, lines,
  }, { session, user: actor });
  await rates.lock();
  doc.entryId = entry._id;
  await doc.save({ session });
  await logAudit({ req, user: actor, action: 'service.post', model: 'AccountingSupplierService', docId: doc._id, after: doc }, session);
  return doc;
}

module.exports = { createService };
