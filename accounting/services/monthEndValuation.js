// Month-end valuation (owner 2026-12-15). Every active non-dollar cash box and bank is valued at the
// month's last-day rate (from the daily rates, or typed by the accountant); one entry on that day moves
// each difference to the UNREALIZED exchange gain/loss accounts, so the month's profit shows it and the
// realized profit stays apart. The dinars themselves never change. Customer wallets and staff custody
// are not cash accounts and keep the rate they came in at. A rerun after late entries posts only the
// extra difference; a locked month or one whose last day has not come is refused.
const crypto = require('crypto');
const moment = require('moment-timezone');
const { Account, AccountingSettings, JournalEntry } = require('../models');
const { getConfig } = require('./config');
const { getBalance } = require('./carrying');
const { getRate } = require('./rates');
const { decimalsOf, lockPostingAccounts, moneyLine } = require('./posting/common');
const { roundHalfAway } = require('./money');
const { resolveAccount } = require('./roles');
const { lockPeriod } = require('./periodLock');
const { TZ, today, isDay } = require('./dates');
const { monthEnd } = require('./posting/schedules');
const ErrorHandler = require('../../utils/errorHandler');

const MONTH = /^\d{4}-\d{2}$/;
const KEY = 'MONTH_END_VALUATION';
const fail = (message) => new ErrorHandler(400, message);
const hash = (data) => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
const previousMonth = (month) => moment.tz(`${month}-01`, 'YYYY-MM-DD', TZ).subtract(1, 'month').format('YYYY-MM');

const valuedEntries = (month, session) => JournalEntry.find({ eventType: 'FX_REVALUATION', status: 'posted', eventKey: new RegExp(`^${KEY}:${month}:`) })
  .select('number day').sort({ createdAt: 1 }).session(session || null).lean();

function cashAccounts(accountsById) {
  return [...accountsById.values()].filter((a) => a.isCash && !a.isGroup && a.isActive && a.currency && a.currency !== 'USD');
}

async function rateFor(currency, day, typed, session) {
  if (Number(typed) > 0) return { currency, rate: Number(typed), source: 'typed' };
  try {
    const found = await getRate(currency, day, { session });
    return { currency, rate: found.rate, source: found.source, day: found.day };
  } catch (error) {
    if (error.statusCode !== 400) throw error;
    return { currency, rate: null, source: 'missing', error: error.message };
  }
}

// Did `month` end with foreign money that was never valued (and is still open)?
async function missingBefore(month, settings, accounts, session) {
  const prev = previousMonth(month);
  const prevEnd = monthEnd(prev);
  if (settings?.lockDate && prevEnd <= settings.lockDate) return null;
  if ((await valuedEntries(prev, session)).length) return null;
  for (const account of accounts) {
    if ((await getBalance(account._id, { session, upToDay: prevEnd })).foreign) return prev;
  }
  return null;
}

async function preview({ month, day, rates = {} } = {}, { session } = {}) {
  if (!MONTH.test(month || '')) throw fail('الشهر غير صالح');
  const end = monthEnd(month);
  if (day !== undefined && day !== null && day !== '' && (!isDay(day) || !day.startsWith(month))) throw fail('اختر يوماً من نفس الشهر');
  const valueDay = day || end;
  const { accountsById } = await getConfig();
  const settings = await AccountingSettings.findOne({ key: 'main' }).session(session || null).lean();
  const accounts = cashAccounts(accountsById);

  const currencies = new Map();
  const rows = [];
  for (const account of accounts) {
    const balance = await getBalance(account._id, { session, upToDay: valueDay });
    if (!balance.foreign && !balance.usd) continue;
    if (!currencies.has(account.currency)) currencies.set(account.currency, await rateFor(account.currency, valueDay, rates?.[account.currency], session));
    const { rate } = currencies.get(account.currency);
    const decimals = await decimalsOf(account.currency);
    const targetUsd = rate ? roundHalfAway((balance.foreign / 10 ** decimals / rate) * 100) : null;
    const differenceUsd = targetUsd === null ? null : targetUsd - balance.usd;
    rows.push({ accountId: account._id, code: account.code, name: account.name, currency: account.currency, office: account.office || null,
      amount: balance.foreign / 10 ** decimals, foreignMinor: balance.foreign, currentUsd: balance.usd, rate, targetUsd, differenceUsd,
      zeroAmount: !balance.foreign, blocked: !rate,
      selected: Boolean(rate) && balance.foreign !== 0 && differenceUsd !== 0 });
  }
  rows.sort((a, b) => a.code.localeCompare(b.code));
  const sum = (filter) => rows.filter((r) => r.selected && filter(r.differenceUsd)).reduce((s, r) => s + r.differenceUsd, 0);
  const gainUsd = sum((d) => d > 0), lossUsd = Math.abs(sum((d) => d < 0));
  const locked = Boolean(settings?.lockDate && end <= settings.lockDate);
  const ended = end <= today();
  const fingerprint = hash({ month, valueDay, rows: rows.map((r) => [String(r.accountId), r.foreignMinor, r.currentUsd, r.rate]) });
  return {
    month, day: valueDay, monthEnd: end, locked, ended, canApply: valueDay === end && ended && !locked,
    currencies: [...currencies.values()], rows, totals: { gainUsd, lossUsd, netUsd: gainUsd - lossUsd },
    valued: await valuedEntries(month, session), previousMissing: await missingBefore(month, settings, accounts, session), fingerprint,
  };
}

// Valued, or nothing that needs it: the month checklist's warning
async function monthStatus(month, { session } = {}) {
  const result = await preview({ month }, { session });
  const pending = result.rows.filter((r) => r.selected);
  return { done: result.valued.length > 0 || pending.length === 0, pending: pending.length };
}

async function apply(input = {}, { session, req }) {
  const { month } = input;
  if (!MONTH.test(month || '')) throw fail('الشهر غير صالح');
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.idempotencyKey || '')) throw fail('معرّف العملية مطلوب');
  const eventKey = `${KEY}:${month}:${input.idempotencyKey}`;
  const existing = await JournalEntry.findOne({ eventKey }).session(session);
  if (existing) return { entryId: existing._id, number: existing.number, alreadyApplied: true };

  const end = monthEnd(month);
  if (end > today()) throw fail(`التقييم يُعتمد في آخر يوم من الشهر (${end}) أو بعده`);
  const settings = await lockPeriod(session);
  if (settings?.lockDate && end <= settings.lockDate) throw fail('الشهر مقفل؛ لا يمكن تسجيل التقييم فيه');
  const ids = new Set((input.accountIds || []).map(String));
  if (!ids.size) throw fail('اختر خزينة واحدة على الأقل');

  const accounts = await Account.find({ _id: { $in: [...ids] } }).session(session).lean();
  await lockPostingAccounts(accounts, session);
  const current = await preview({ month, rates: input.rates }, { session });
  if (!input.fingerprint || input.fingerprint !== current.fingerprint) throw new ErrorHandler(409, 'تغيّرت الأرصدة أو الأسعار منذ المعاينة؛ حدّث المعاينة قبل الاعتماد');
  const chosen = current.rows.filter((r) => ids.has(String(r.accountId)));
  if (chosen.length !== ids.size || chosen.some((r) => r.blocked)) throw fail('خزينة مختارة بلا سعر صرف أو غير قابلة للتقييم');
  const moving = chosen.filter((r) => r.differenceUsd);
  if (!moving.length) throw fail('الخزائن المختارة مطابقة لسعر آخر الشهر؛ لا حاجة إلى قيد');

  const config = await getConfig();
  const counterpart = async (role) => resolveAccount(config.settings?.accountRoles?.[role] ? role : 'fx_gain_loss');
  const gain = await counterpart('fx_unrealized_gain');
  const loss = await counterpart('fx_unrealized_loss');
  const byId = new Map(accounts.map((a) => [String(a._id), a]));
  const lines = [];
  for (const row of moving) {
    const up = row.differenceUsd > 0, usd = Math.abs(row.differenceUsd);
    const cashLine = moneyLine(byId.get(String(row.accountId)), up ? 'debit' : 'credit', 0, usd, { label: `تقييم آخر الشهر بسعر ${row.rate}` });
    cashLine.amountCurrency = 0;
    lines.push(cashLine, { accountId: (up ? gain : loss)._id, [up ? 'credit' : 'debit']: usd, label: row.name, ...(row.office && { office: row.office }) });
  }
  const rateText = current.currencies.filter((c) => chosen.some((r) => r.currency === c.currency)).map((c) => `${c.currency} ${c.rate}`).join('، ');
  const entry = await require('./ledger').postEntry({ eventType: 'FX_REVALUATION', eventKey, date: end, countRule: 'skip',
    source: { model: 'AccountingSettings', id: settings._id }, description: `تقييم العملات آخر شهر ${month} (${rateText})`,
    notes: ['فروقات غير محققة: الدنانير لم تُصرف بعد؛ تقييم الشهر القادم يصحّحها إن تغيّر السعر.'], lines,
  }, { session, user: req.user, onLocked: 'reject' });

  for (const row of moving) {
    const after = await getBalance(row.accountId, { session, upToDay: end });
    if (after.foreign !== row.foreignMinor || after.usd !== row.targetUsd) throw fail('لم يطابق أثر القيد المعاينة؛ أُلغيت العملية');
  }
  await require('./audit').logAudit({ req, action: 'cash.monthEndValuation', model: 'AccountingSettings', docId: settings._id,
    after: { month, rates: current.currencies, rows: moving.map((r) => ({ code: r.code, rate: r.rate, differenceUsd: r.differenceUsd })), entryId: entry._id } }, session);
  return { entryId: entry._id, number: entry.number, accounts: moving.length };
}

module.exports = { preview, apply, monthStatus };
