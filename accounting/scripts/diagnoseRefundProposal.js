// READ ONLY diagnosis (owner 2026-12-03): why a card refund line gets no proposal.
// Usage: node accounting/scripts/diagnoseRefundProposal.js [day] [amount]
//        defaults: 2026-11-03 237.72  — reads only, writes nothing.
require('dotenv').config();
// The same connection settings as app.js (Atlas SRV through public DNS, system certificates)
const dnsServers = (process.env.MONGO_DNS_SERVERS || '').split(',').map(s => s.trim()).filter(Boolean);
if (dnsServers.length) require('node:dns').setServers(dnsServers);
if (process.env.MONGO_USE_SYSTEM_CA === 'true') {
  const tls = require('node:tls');
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
}
const mongoose = require('mongoose');

(async () => {
  const day = process.argv[2] || '2026-11-03';
  const amount = Number(process.argv[3] || 237.72);
  await mongoose.connect(process.env.MONGO_URL_2 || process.env.MONGO_URL); // the database the app uses
  console.log('database:', mongoose.connection.db.databaseName);
  const { BankStatementLine, SupplierBill } = require('../models/documents');
  const { Account } = require('../models');
  const payables = require('../services/posting/payables');
  const refund = require('../services/posting/bankRefund');

  const lines = await BankStatementLine.find({ day, amount: { $in: [Math.round(amount * 100), -Math.round(amount * 100)] } }).lean();
  for (const line of lines) {
    const bank = await Account.findById(line.accountId).lean();
    console.log('\nLINE', line._id, bank?.code, bank?.name, bank?.currency, '| amount', line.amount, '| status', line.lineStatus,
      '| kind', line.movementKind, '| original', line.originalAmount, line.originalCurrency, '|', line.description);
  }
  const credits = await SupplierBill.find({ isCreditNote: true, status: 'posted', day: { $lte: day }, total: amount }).populate('vendorId', 'name').lean();
  for (const credit of credits) {
    const original = await SupplierBill.findById(credit.originalBillId).populate('vendorId', 'name').lean();
    console.log('\nCREDIT', credit.number, credit.day, credit.total, credit.currency, 'vendor:', credit.vendorId?.name,
      '\n  original bill:', original?.number, original?.day, original?.total, original?.currency, 'vendor:', original?.vendorId?.name,
      '\n  AP balance of original (negative = supplier owes us):', await payables.apBalance(payables.billKey(original?._id)));
  }
  const refundLine = lines.find(l => l.amount > 0 && l.lineStatus === 'unmatched');
  if (refundLine) {
    const found = await refund.list({ accountId: String(refundLine.accountId), lineId: String(refundLine._id), status: 'all', all: true,
      from: require('../services/dates').addDays(day, -180), to: day });
    console.log('\nCANDIDATES:', found.total, 'truncated:', found.truncated, 'original read from line:', JSON.stringify(found.original));
    const originals = new Set(credits.map(c => String(c.originalBillId)));
    for (const row of found.results.filter(r => originals.has(String(r.billId)) || Math.abs(Number(r.amount) - amount) < 0.005))
      console.log(' ', row.number, row.day, row.amount, row.currency, row.vendorName, '| status', row.status, '| canMatch', row.canMatch,
        '| credit', row.hasUnreceivedCredit, '| merchantMismatch', row.merchantMismatch, '(statement merchant:', row.statementVendorName, ')',
        '| problems', JSON.stringify(row.matchProblems));
  }
  await mongoose.disconnect();
})().catch(error => { console.error(error.message); process.exit(1); });
