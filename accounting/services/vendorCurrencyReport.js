const { SupplierBill, SupplierPayment, SupplierReceipt } = require('../models/documents');
const { getConfig } = require('./config');
const { roundHalfAway } = require('./money');

// Original document currencies, never today's conversion of the USD ledger.
// Open equivalents are explicitly at each bill's booked USD value, because
// allocations, credit notes and netting settle the existing USD payable key.
async function build(vendorId, openBills, { showCanceled = false, ledgerRows = [] } = {}) {
  const status = { $in: showCanceled ? ['posted', 'canceled'] : ['posted'] };
  const [bills, payments, receipts, config] = await Promise.all([
    SupplierBill.find({ vendorId, status }).select('number day currency total totalUsd status isCreditNote originalBillId paidBeforeCount note createdAt').sort({ day: -1, createdAt: -1, _id: -1 }).lean(),
    SupplierPayment.find({ vendorId, status }).select('number day currency amount status fromAdvance allocations advancePaymentId advanceAmount isHistorical autoFromBillId entryId note createdAt').sort({ day: -1, createdAt: -1, _id: -1 }).lean(),
    SupplierReceipt.find({ vendorId, status }).select('number day currency amount status entryId note createdAt').sort({ day: -1, createdAt: -1, _id: -1 }).lean(),
    getConfig(),
  ]);
  const openById = new Map(openBills.map(bill => [String(bill._id), bill.open]));
  const nativeById = new Map(openBills.map(bill => [String(bill._id), bill.openNative]));
  const groups = new Map();
  const digits = currency => config.currencies.get(currency)?.decimals ?? 2;
  const group = currency => {
    if (!groups.has(currency)) groups.set(currency, { currency, billed: 0, creditNotes: 0, payments: 0, receipts: 0, openEquivalent: 0 });
    return groups.get(currency);
  };
  const rounded = (amount, currency) => roundHalfAway(amount * 10 ** digits(currency)) / 10 ** digits(currency);
  const invoiceRows = bills.map(bill => {
    const openUsd = bill.status === 'posted' && !bill.isCreditNote ? (openById.get(String(bill._id)) || 0) : null;
    const openEquivalent = openUsd === null ? null : !openUsd ? 0 : nativeById.get(String(bill._id)) ?? (bill.totalUsd > 0 ? rounded(openUsd / bill.totalUsd * bill.total, bill.currency) : null);
    if (bill.status === 'posted') {
      group(bill.currency)[bill.isCreditNote ? 'creditNotes' : 'billed'] += Number(bill.total || 0);
      if (openEquivalent !== null) group(bill.currency).openEquivalent += openEquivalent;
    }
    return { ...bill, openUsd, openEquivalent, url: `/accounting/bills/${bill._id}` };
  });
  const paymentRows = payments.map(payment => {
    const currency = payment.currency || 'USD';
    const amount = payment.fromAdvance ? payment.advancePaymentId ? payment.advanceAmount : (payment.allocations || []).reduce((sum, line) => sum + line.amountUsd, 0) / 100 : payment.amount;
    // Using an already paid advance does not pay that money again.
    if (payment.status === 'posted' && !payment.fromAdvance && Number.isFinite(amount)) group(currency).payments += amount;
    return { ...payment, currency, amount, kind: payment.fromAdvance ? 'advance_allocation' : 'payment', url: payment.entryId ? `/accounting/entries/${payment.entryId}` : null };
  });
  const receiptRows = receipts.map(receipt => {
    const currency = receipt.currency || 'USD';
    if (receipt.status === 'posted' && Number.isFinite(receipt.amount)) group(currency).receipts += receipt.amount;
    return { ...receipt, currency, kind: 'receipt', url: receipt.entryId ? `/accounting/entries/${receipt.entryId}` : null };
  });
  const settlements = [...paymentRows, ...receiptRows].sort((a, b) => b.day.localeCompare(a.day) || new Date(b.createdAt) - new Date(a.createdAt) || String(b._id).localeCompare(String(a._id)));
  const totals = [...groups.values()].sort((a, b) => a.currency.localeCompare(b.currency)).map(row => ({ ...row,
    ...Object.fromEntries(['billed', 'creditNotes', 'payments', 'receipts', 'openEquivalent'].map(field => [field, rounded(row[field], row.currency)])) }));
  const movements = await nativeMovements(vendorId, ledgerRows, rounded);
  const currencies = [...new Set([...bills.map(row => row.currency), ...settlements.map(row => row.currency), ...movements.map(row => row.currency)])].filter(Boolean).sort();
  return { totals, invoices: invoiceRows, settlements, movements, currencies, openEquivalentBasis: 'bill_book_value' };
}

// The statement's payable movements (given oldest first) in their document's own currency, returned
// newest first with the balance owed after each one in that currency (owner 2026-12-11). A bill's
// movements (the bill, its edits, payments and corrections) use the bill's booked rate, so a paid bill
// ends at zero; an advance or a receipt uses its own document's rate; anything else stays in dollars.
async function nativeMovements(vendorId, ledgerRows, rounded) {
  const ids = (model) => ledgerRows.filter(row => row.source?.model === model).map(row => row.source.id);
  const [bills, payments, receipts] = await Promise.all([
    SupplierBill.find({ vendorId }).select('currency total totalUsd').lean(),
    SupplierPayment.find({ _id: { $in: ids('AccountingSupplierPayment') } }).select('currency amount allocations advanceUsd').lean(),
    SupplierReceipt.find({ _id: { $in: ids('AccountingSupplierReceipt') } }).select('currency amount allocations advanceUsd').lean(),
  ]);
  // The currency of each document and its native units per USD cent
  const rates = new Map();
  for (const bill of bills) if (bill.totalUsd > 0) rates.set(`BILL:${bill._id}`, { currency: bill.currency || 'USD', perCent: bill.total / bill.totalUsd });
  // What a payment in the bill's own currency paid on that bill, as typed (its dollars read back at
  // the bill's rate can be a few units off)
  const typed = new Map();
  for (const doc of [...payments, ...receipts]) {
    const cents = (doc.allocations || []).reduce((sum, line) => sum + (line.amountUsd || 0), 0) + (doc.advanceUsd || 0);
    if (doc.currency && doc.amount > 0 && cents > 0) rates.set(`DOC:${doc._id}`, { currency: doc.currency, perCent: doc.amount / cents });
    for (const line of doc.allocations || []) if (Number.isFinite(line.amount)) typed.set(`${doc._id}|BILL:${line.billId}`, line.amount);
  }
  const balances = new Map();
  return ledgerRows.map(row => {
    // A payment in the bill's own currency: its own rate is what was really paid (older payments kept
    // only their total); otherwise the bill's rate, then the document's, then dollars
    const bill = rates.get(row.line.apKey), doc = rates.get(`DOC:${row.source?.id}`);
    const rate = (bill && doc && doc.currency === bill.currency ? doc : bill) || doc || { currency: 'USD', perCent: 0.01 };
    const exact = typed.get(`${row.source?.id}|${row.line.apKey}`);
    const native = (cents) => !cents ? 0 : exact !== undefined ? exact : rounded(cents * rate.perCent, rate.currency);
    const billed = native(row.line.credit);
    const paid = native(row.line.debit);
    const balance = rounded((balances.get(rate.currency) || 0) + billed - paid, rate.currency);
    balances.set(rate.currency, balance);
    return { _id: row._id, number: row.number, day: row.day, description: row.line.label || row.description, eventType: row.eventType,
      status: row.status, reversalOf: row.reversalOf, currency: rate.currency, billed, paid, balance };
  }).reverse();
}

module.exports = { build };
