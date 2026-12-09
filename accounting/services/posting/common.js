// Building blocks shared by every posting function: currency conversion, valuing money that
// leaves an account at its average carrying rate (spec 2.4), the FX line, document numbers.
const ErrorHandler = require('../../../utils/errorHandler');
const { Account } = require('../../models');
const { getConfig } = require('../config');
const { resolveAccount } = require('../roles');
const { getRate, markRateUsed } = require('../rates');
const { getBalance, valueOutflow } = require('../carrying');
const { toMinor, convertToUsdMinor, USD } = require('../money');
const { nextSeq } = require('../counter');
const { yearOf, toDay } = require('../dates');

const fail = (message) => new ErrorHandler(400, message);

// Serialize balance-sensitive postings that use the same cash or staff-advance account.
async function lockPostingAccounts(accounts, session) {
  const unique = [...new Map(accounts.filter(Boolean).map((account) => [String(account._id), account])).values()]
    .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  for (const account of unique) {
    const result = await Account.updateOne(
      { _id: account._id, isActive: true }, { $inc: { postingVersion: 1 } }, { session },
    );
    if (result.modifiedCount !== 1) throw fail(`Account ${account.name} is no longer available`);
  }
}

async function isBeforeCashCount(day) {
  const { count } = await getConfig();
  return !!count && (day < count.day || (day === count.day && count.endOfDay));
}

// Accounts with no currency are kept in USD only
const currencyOf = (account) => account.currency || USD;
const isForeign = (account) => currencyOf(account) !== USD;

async function getAccount(id, what = 'الحساب') {
  const { accountsById } = await getConfig();
  const account = id && accountsById.get(String(id));
  if (!account) throw fail(`${what} غير موجود`);
  if (account.isGroup) throw fail(`${what}: لا يمكن استخدام حساب مجموعة`);
  if (!account.isActive) throw fail(`${what} (${account.code}) مؤرشف`);
  return account;
}

async function decimalsOf(currency) {
  const { currencies } = await getConfig();
  const found = currencies.get(currency);
  if (!found) throw fail(`العملة ${currency} غير معرّفة`);
  if (!found.isActive) throw fail(`العملة ${currency} مؤرشفة`);
  return found.decimals;
}

async function toCurrencyMinor(amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0) throw fail('المبلغ غير صالح');
  return toMinor(value, await decimalsOf(currency));
}

// Collects the daily rates used, so they are locked once the entry is saved
class RateBook {
  constructor(session, { nearest = false } = {}) {
    this.session = session;
    this.nearest = nearest;
    this.ids = [];
    this.fallbacks = [];
  }

  async rate(currency, day, docRate) {
    const found = await getRate(currency, day, { docRate, session: this.session, nearest: this.nearest });
    if (found.rateId) this.ids.push(found.rateId);
    if (found.source === 'previous') this.fallbacks.push(`سعر ${currency} ليوم ${found.day} (لا يوجد سعر ليوم ${toDay(day)})`);
    if (found.source === 'next') this.fallbacks.push(`سعر ${currency} ليوم ${found.day}، أقرب سعر بعد ${toDay(day)} (لا يوجد سعر قبله)`);
    return found.rate;
  }

  async toUsd(foreignMinor, currency, day, docRate) {
    if (currency === USD) return foreignMinor;
    const rate = await this.rate(currency, day, docRate);
    return convertToUsdMinor(foreignMinor, await decimalsOf(currency), rate);
  }

  async lock() {
    for (const id of this.ids) await markRateUsed(id, this.session);
  }
}

// USD value of money leaving `account` (owner 2026-12-09):
// 1. an operation with its own rate (`docRate`: typed, or implied by its two amounts) uses it;
//    a staff member's custody/loan (employeeId) and a customer's wallet (partnerId) keep their
//    average first: they come back at the rate they went out at (owner 2026-10-04);
// 2. otherwise the account's average, from its balance on the operation's day, only while that
//    balance is held (positive; a wallet's is a credit) and only for the part it covers; the rest,
//    or a negative/empty/mixed balance (a statement not imported yet), goes at the day's rate;
// 3. taking out the whole held balance takes out all its dollars: no dollars stay on 0 lira, and
//    the real exchange difference shows on that operation.
async function valueOut(account, foreignMinor, { day, docRate, rates, partnerId, employeeId }) {
  if (!isForeign(account)) return foreignMinor;
  const currency = currencyOf(account);
  const balance = await getBalance(account._id, { partnerId, employeeId, session: rates.session, ...(day && { upToDay: toDay(day) }) });
  const sign = partnerId ? -1 : 1;
  const held = { foreign: balance.foreign * sign, usd: balance.usd * sign };
  const usable = held.foreign > 0 && held.usd > 0;
  let usd;
  if (usable && foreignMinor === held.foreign) usd = held.usd;
  else if ((Number(docRate) > 0 && !partnerId && !employeeId) || !usable) usd = await rates.toUsd(foreignMinor, currency, day, docRate);
  else {
    const covered = Math.min(foreignMinor, held.foreign);
    usd = valueOutflow(held, covered) + (foreignMinor > covered ? await rates.toUsd(foreignMinor - covered, currency, day, docRate) : 0);
  }
  // The books are in dollar cents: an amount worth less than half a cent (a 0.21 lira fee) still
  // leaves at one cent while the account holds dollars to give, instead of moving nothing
  if (usd === 0 && foreignMinor > 0 && held.usd > 0) return 1;
  return usd;
}

// A line on `account` for `foreignMinor` (its own currency) worth `usd` cents
function moneyLine(account, side, foreignMinor, usd, extra = {}) {
  const line = {
    accountId: account._id,
    debit: side === 'debit' ? usd : 0,
    credit: side === 'credit' ? usd : 0,
    ...extra,
  };
  if (isForeign(account)) {
    line.currency = currencyOf(account);
    line.amountCurrency = side === 'debit' ? foreignMinor : -foreignMinor;
  }
  if (account.office && !line.office) line.office = account.office;
  return line;
}

// Whatever does not balance after valuing each side at its own rate is an exchange gain/loss
async function addFxLine(lines, office, label = 'فرق صرف') {
  const debit = lines.reduce((sum, line) => sum + (line.debit || 0), 0);
  const credit = lines.reduce((sum, line) => sum + (line.credit || 0), 0);
  const difference = debit - credit;
  if (difference === 0) return lines;
  const config = await require('../config').getConfig();
  const role = difference > 0 ? 'fx_realized_gain' : 'fx_realized_loss';
  const fx = await resolveAccount(config.settings?.accountRoles?.[role] ? role : 'fx_gain_loss');
  lines.push({
    accountId: fx._id,
    debit: difference < 0 ? -difference : 0,
    credit: difference > 0 ? difference : 0,
    label,
    ...(office && { office }),
  });
  return lines;
}

// BILL/2026/0001 - from the counters, inside the transaction: no gaps, no duplicates
async function nextDocNumber(prefix, day, session) {
  const year = yearOf(day);
  const seq = await nextSeq(`DOC:${prefix}:${year}`, session);
  return `${prefix}/${year}/${String(seq).padStart(4, '0')}`;
}

async function findExisting(Model, idempotencyKey, session) {
  if (!idempotencyKey) return null;
  return Model.findOne({ idempotencyKey }).session(session);
}

async function officeExists(office) {
  const { offices } = await getConfig();
  return !!office && offices.has(office);
}

module.exports = {
  fail,
  currencyOf,
  isForeign,
  getAccount,
  decimalsOf,
  toCurrencyMinor,
  RateBook,
  valueOut,
  moneyLine,
  addFxLine,
  lockPostingAccounts,
  isBeforeCashCount,
  nextDocNumber,
  findExisting,
  officeExists,
  resolveAccount,
};
