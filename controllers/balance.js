const Balance = require('../models/balance');
const mongoose = require('mongoose');
const Orders = require('../models/order');
const Users = require('../models/user');
const Wallets = require('../models/wallet');
const UserStatement = require('../models/userStatement');
const OrderPaymentHistory = require('../models/orderPaymentHistory');
const Activities = require('../models/activities');

const ErrorHandler = require('../utils/errorHandler');
const { errorMessages } = require('../constants/errorTypes');
const { uploadToGoogleCloud } = require('../utils/googleClould');
const { emitAccountingEvent } = require('../accounting/services/events');
const { runInTransaction } = require('../accounting/services/transaction');
const { debtSource } = require('../accounting/services/moneyAccounts');
const { assertOpenPeriod } = require('../accounting/services/periodGuard');
const { officeCodes } = require('../utils/offices');

module.exports.getBalances = async (req, res, next) => {
  try {
    const { tabType, officeType } = req.query;

    const matchQuery = { $match: { balanceType: 'debt', status: tabType, createdOffice: officeType || 'tripoli' } }

    let debts = (await Balance.aggregate([
      { ...matchQuery },
      {
        $group: {
          _id: '$owner',
          debts: { $push: '$$ROOT' } // Push each document into the debts array
        }
      },
      {
        $group: {
          _id: null,
          results: {
            $push: {
              $cond: {
                if: { $gt: [{ $size: '$debts' }, 1] },
                then: '$debts',
                else: { $arrayElemAt: ['$debts', 0] } // If only one debt, return it as an object
              }
            }
          }
        }
      },
      {
        $sort: {
          updatedAt: -1,
        }
      },
      {
        $project: {
          _id: 0
        }
      }
    ]))[0]?.results
    debts = await Balance.populate(debts, [{ path: "order" }, { path: "owner" }, { path: "createdBy" }, { path: "manualClosure.closedBy", select: "firstName lastName" }, { path: "officeHistory.by", select: "firstName lastName" }]);
    await require('../accounting/services/reports/writeOffBalances').annotateDebts(debts);

    const credits = await Balance.find({ balanceType: 'credit' }).populate(['owner', 'order', 'createdBy']);
    let countList = (await Balance.aggregate([
      {
        $group: {
          _id: null,
          openedDebtsCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$status", 'open'] }, { $eq: ["$createdOffice", officeType] }] },
                1,
                0
              ]
            }
          },
          closedDebtsCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$status", 'closed'] }, { $eq: ["$createdOffice", officeType] }] },
                1,
                0
              ]
            }
          },
          waitingApprovalDebtsCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$status", 'waitingApproval'] }, { $eq: ["$createdOffice", officeType] }] },
                1,
                0
              ]
            }
          },
          overdueDebtsCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$status", 'overdue'] }, { $eq: ["$createdOffice", officeType] }] },
                1,
                0
              ]
            }
          },
          lostDebtsCount: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ["$status", 'lost'] }, { $eq: ["$createdOffice", officeType] }] },
                1,
                0
              ]
            }
          },
        }
      },
      {
        $project: {
          _id: 0
        }
      }
    ]))[0];

    if (!countList) {
      countList = {
        openedDebtsCount: 0,
        closedDebtsCount: 0,
        overdueDebtsCount: 0,
        lostDebtsCount: 0,
        waitingApprovalDebtsCount: 0
      }
    }

    res.status(200).json({ debts, credits, countList });
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(404, errorMessages.SERVER_ERROR));
  }
}

module.exports.createBalance = async (req, res, next) => {
  try {
    const { balanceType, amount, currency, orderId, customerId, notes, createdOffice, debtType } = req.body;
    // customerId is only needed when the debt is not tied to an order
    if (!Number.isFinite(Number(amount)) || Number(amount) <= 0 || !['USD', 'LYD'].includes(currency)) {
      return next(new ErrorHandler(400, 'Debt amount must be positive and currency must be USD or LYD'));
    }
    if (!balanceType || !amount || !currency || (!customerId && !orderId) || !notes || !createdOffice) {
      return next(new ErrorHandler(400, errorMessages.FIELDS_EMPTY));
    }

    // A debt on an order belongs to whoever owns the order, so it follows the order
    // if its customer is changed later (see syncOrderDebtsOwner in updateOrder)
    const result = await runInTransaction(async (session) => {
      await assertOpenPeriod(req.user, new Date(), { session });
      let order;
      let user;
      if (orderId) {
        order = await Orders.findOne({ orderId: String(orderId).trim() }).session(session).populate('user');
        if (!order || order.isDeleted || order.isCanceled) throw new ErrorHandler(404, errorMessages.ORDER_NOT_FOUND);
        await Orders.updateOne({ _id: order._id }, { $inc: { accountingMutationVersion: 1 } }, { session });
        if (!order.user) throw new ErrorHandler(400, errorMessages.USER_NOT_FOUND);
        if (debtType === 'receivedGoods' && await Balance.exists({ order: order._id, deliveryInvoiceId: { $exists: true }, status: { $ne: 'canceled' } }).session(session)) {
          throw new ErrorHandler(400, 'متبقي التسليم مسجل بالفعل لكل طرد؛ استخدم ديون فاتورة التسليم بدل إضافة دين مكرر');
        }
        user = order.user;

        if (customerId && String(user.customerId).toLowerCase() !== String(customerId).trim().toLowerCase()) {
          throw new ErrorHandler(400, errorMessages.BALANCE_ORDER_CUSTOMER_MISMATCH);
        }
      } else {
        user = await Users.findOne({ customerId }).session(session);
        if (!user) throw new ErrorHandler(400, errorMessages.USER_NOT_FOUND);
      }

      // General service sales need no funding source; their supplier cost is independent.
      // Linked debts remain reminders of their original invoice/shipping claim.
      let source;
      const serviceSale = balanceType === 'debt' && debtType === 'general';
      if (serviceSale) {
        // Customer selling price is independent of the supplier cost and funding account.
        await require('../accounting/services/roles').resolveAccount('deferred_service_revenue');
        await require('../accounting/services/roles').resolveAccount('revenue_services');
      } else if (balanceType === 'debt') {
        try {
          source = await debtSource({ accountId: req.body.sourceAccountId, currency, orderLinked: !!order && debtType !== 'general' });
        } catch (error) {
          throw new ErrorHandler(400, error.message);
        }
      }

      const [balance] = await Balance.create([{
        balanceType,
        amount,
        currency,
        notes,
        createdOffice,
        order: order ? order : undefined,
        owner: user,
        createdBy: req.user,
        initialAmount: amount,
        debtType,
        accountingKind: serviceSale ? 'service_sale' : undefined,
        followsOrder: !!order,
        source,
      }], { session });
      await emitAccountingEvent('balance', balance._id, {}, req.user, { session });

      return balance;
    });
    res.status(200).json(result);
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
}

// What a purchase order still owes beyond its open invoice debts: fills the new-debt form (owner
// 2026-11-30). Amounts are dollar cents; rate is the system dollar rate, to show dinars
module.exports.purchaseRemaining = async (req, res, next) => {
  try {
    const orderId = String(req.query.orderId || '').trim();
    if (!orderId) return next(new ErrorHandler(400, errorMessages.FIELDS_EMPTY));
    const [row] = await require('../accounting/services/purchaseRemaining').purchaseRemaining({ orderNumber: orderId });
    if (!row) return res.status(200).json({ found: false });
    const { user, ...rest } = row;
    res.status(200).json({ found: true, ...rest });
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

// ---- Paying a debt with loyalty points (owner 2026-11-24) ----
// Points pay a debt opened on an order for its purchase invoice or its shipping (received goods), in
// dollars, under the same rules as any payment with points: at most 20% of what that invoice billed,
// less the points already used on it (loyalty.redeem). A general debt, or a debt in dinars, is not
// paid with points. The points credit the order's receivable, which the debt stands for.
const loyaltyService = () => require('../accounting/services/loyalty');
function debtPointsTarget(debt) {
  const orderId = debt.order?._id || debt.order;
  if (!orderId || !['invoice', 'receivedGoods'].includes(debt.debtType)) return { reason: 'النقاط تسدد فقط ديون الطلبيات: متبقي الشراء أو الشحن' };
  if (debt.currency !== 'USD') return { reason: 'النقاط تسدد الديون بالدولار فقط' };
  // A shipping debt names its package; an old one made by hand does not, and its points could land on
  // the shipping of another package, one not delivered yet
  if (debt.debtType === 'receivedGoods' && !debt.deliveryPackageId) return { reason: 'دين شحن قديم لا يحدد الطرد؛ يُسدد بالمال فقط' };
  return { target: { orderId: String(orderId), category: debt.debtType, ...(debt.deliveryPackageId && { packageIds: [String(debt.deliveryPackageId)] }) } };
}

// GET /balances/:id/points: what the customer's points can pay on this debt. The same shape as the
// order's quote, with the most points held to what is left of the debt.
module.exports.debtPointsQuote = async (req, res, next) => {
  try {
    const debt = await Balance.findById(req.params.id).select('owner order debtType currency amount deliveryPackageId status').lean();
    if (!debt) return next(new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND));
    const { target, reason } = debtPointsTarget(debt);
    const debtCents = Math.round(Number(debt.amount || 0) * 100);
    if (!target || !(debtCents > 0)) return res.status(200).json({ quote: null, reason: reason || 'لا يوجد متبقي على هذا الدين' });
    const { settings } = await require('../accounting/services/config').getConfig();
    const quote = await loyaltyService().redeemQuote({ userId: debt.owner, target });
    const maxPoints = settings?.liveEnabled ? Math.max(0, Math.min(quote.maxPoints, debtCents)) : 0;
    res.status(200).json({ quote: { ...quote, maxPoints, owedCents: Math.min(quote.owedCents, debtCents) } });
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

module.exports.createPaymentHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { createdAt, rate, amount, currency } = req.body;

    const roundToTwo = (num) => Math.round(num * 100) / 100;

    // Loyalty points sent with the payment: they pay first, the money (if any) pays the rest. Points
    // alone (no amount) are a payment of their own.
    let points;
    try {
      points = loyaltyService().pointsOfPayment(req.body.points);
    } catch (error) {
      return next(error);
    }
    const pointsOnly = points > 0 && (amount === undefined || amount === null || amount === '' || Number(amount) === 0);

    const rateValue = rate === undefined || rate === null || rate === '' ? 0 : Number(rate);
    if (!createdAt || (!pointsOnly && (!amount || !currency))) {
      return next(new ErrorHandler(400, errorMessages.FIELDS_EMPTY));
    }
    if (!pointsOnly && (!Number.isFinite(Number(amount)) || roundToTwo(Number(amount)) <= 0)) {
      return next(new ErrorHandler(400, 'Payment amount must be a positive number'));
    }
    if (typeof rate === 'boolean' || !Number.isFinite(rateValue) || rateValue < 0) {
      return next(new ErrorHandler(400, 'Exchange rate must be a non-negative number'));
    }
    // Paid today; an earlier day only by an admin (owner 2026-11-28), never a later one
    {
      const { toDay } = require('../accounting/services/dates');
      if (Number.isNaN(new Date(createdAt).getTime())) return next(new ErrorHandler(400, 'تاريخ السداد غير صالح'));
      const paidDay = toDay(new Date(createdAt)), today = toDay(new Date());
      if (paidDay > today) return next(new ErrorHandler(400, 'لا يمكن السداد بتاريخ لاحق لليوم'));
      if (paidDay < today && !req.user?.roles?.isAdmin) return next(new ErrorHandler(403, 'السداد بتاريخ سابق للأدمن فقط'));
    }
    try {
      await assertOpenPeriod(req.user, createdAt);
    } catch (error) {
      return next(error);
    }

    const files = [];
    if (req.files) {
      for (let i = 0; i < req.files.length; i++) {
        const uploadedImg = await uploadToGoogleCloud(req.files[i], "exios-admin-debts-history");
        files.push({
          path: uploadedImg.publicUrl,
          filename: uploadedImg.filename,
          folder: uploadedImg.folder,
          bytes: uploadedImg.bytes,
          fileType: req.files[i].mimetype
        });
      }
    }
    req.body.attachments = files;

    const result = await runInTransaction(async (session) => {
      await assertOpenPeriod(req.user, createdAt, { session });
      const existingBalance = await Balance.findOne({ _id: id }).session(session).populate(['owner', 'order']);
      if (!existingBalance) {
        throw new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND);
      }

      if (existingBalance.deliveryInvoiceId) {
        const invoice = await require('../models/invoice').findById(existingBalance.deliveryInvoiceId).session(session);
        const pkg = invoice?.list?.find(item => String(item.packageId) === String(existingBalance.deliveryPackageId));
        if (!invoice || invoice.isCanceled || !pkg || pkg.canceledAt || !['open', 'overdue'].includes(existingBalance.status)) throw new ErrorHandler(400, 'فاتورة التسليم أو دين الطرد غير متاح للسداد');
        if (!Number.isFinite(new Date(createdAt).getTime()) || new Date(createdAt).toISOString().slice(0, 10) < new Date(invoice.createdAt).toISOString().slice(0, 10)) throw new ErrorHandler(400, 'تاريخ السداد لا يمكن أن يسبق تاريخ فاتورة التسليم');
        invoice.markModified('settlement');
        await invoice.save({ session });
        if (currency === 'LYD') {
          const limits = await require('../accounting/services/walletRate').lydRateLimits(createdAt);
          if (limits && rateValue < limits.minimum) throw new ErrorHandler(400, 'سعر الصرف أقل من الحد المسموح');
        }
      }

      if (!pointsOnly && existingBalance.currency === 'LYD' && currency === 'USD') {
        throw new ErrorHandler(400, errorMessages.BALANCE_CURRENCY_NOT_ACCEPTED);
      }

      if (existingBalance.amount === 0) {
        throw new ErrorHandler(400, errorMessages.BALANCE_ALREADY_PAID);
      }

      if (points > 0) {
        if (existingBalance.manualClosure?.closedAt || ['lost', 'canceled', 'closed'].includes(existingBalance.status)) {
          throw new ErrorHandler(400, 'هذا الدين مغلق؛ لا يُسدد بالنقاط');
        }
        const { target, reason } = debtPointsTarget(existingBalance);
        if (!target) throw new ErrorHandler(400, reason);
        const pointsUsd = points / 100;
        // The money in the debt's currency (dollars): with the points, never more than is left
        const moneyOnDebt = pointsOnly ? 0 : (currency !== existingBalance.currency ? (rateValue > 0 ? roundToTwo(Number(amount) / rateValue) : 0) : roundToTwo(Number(amount)));
        if (roundToTwo(moneyOnDebt + pointsUsd) > Number(existingBalance.amount) + 0.000001) {
          throw new ErrorHandler(400, `النقاط مع المبلغ أكثر من المتبقي على الدين (${existingBalance.amount} $)`);
        }
        const moneyUsdCents = pointsOnly ? 0 : loyaltyService().moneyUsdCents(Number(amount), currency, rateValue);
        const redeemed = await loyaltyService().redeemInPayment({ userId: existingBalance.owner._id, target, points, pointsOnly: false, moneyUsdCents }, { session, req, applyToDebts: false });
        const movement = await require('../models/loyaltyPoint').findOne({ kind: 'redeem', journalEntryId: redeemed.journalEntryId }).sort({ _id: 1 }).select('_id').session(session).lean();
        const left = Math.max(0, roundToTwo(Number(existingBalance.amount) - pointsUsd));
        const paidWithPoints = await Balance.findOneAndUpdate({ _id: id, amount: existingBalance.amount }, {
          $set: { amount: left, ...(left === 0 && { status: 'waitingApproval' }) },
          $push: { paymentHistory: {
            _id: new mongoose.Types.ObjectId(), createdAt, amount: pointsUsd, currency: 'USD', rate: 0, paymentType: 'points', points,
            ...(movement && { redemptionId: movement._id }), ...(req.body.notes && { notes: String(req.body.notes).slice(0, 500) }),
          } },
        }, { new: true, session });
        if (!paidWithPoints) throw new ErrorHandler(409, 'This debt was just changed by someone else. Refresh and try again.');
        // The money below pays what the points left
        existingBalance.amount = left;
        if (pointsOnly) {
          if (existingBalance.deliveryInvoiceId) await require('../utils/partialDelivery').refresh(existingBalance.deliveryInvoiceId, session);
          return paidWithPoints;
        }
        if (!(left > 0)) throw new ErrorHandler(400, 'النقاط سددت كامل الدين؛ لا حاجة لمبلغ من المحفظة');
      }

      if (currency !== existingBalance.currency && rateValue <= 0) {
        throw new ErrorHandler(400, errorMessages.BALANCE_RATE_ZERO);
      }

      // Dinars on a dollar debt are counted no lower than the accountant's rate minus the tolerance,
      // as order wallet payments are (nothing is enforced while no dinar rate has been entered)
      if (currency === 'LYD' && existingBalance.currency === 'USD') {
        const limits = await require('../accounting/services/walletRate').lydRateLimits(createdAt);
        if (limits && rateValue < limits.minimum - 1e-9) {
          throw new ErrorHandler(400, `سعر الصرف ${rateValue} أقل من المسموح. سعر المحاسب ${limits.rate}، وأقل سعر مسموح ${limits.minimum}`);
        }
      }

      const wallet = await Wallets.findOne({
        user: existingBalance.owner._id,
        currency,
      }).session(session);
      if (!wallet) throw new ErrorHandler(404, errorMessages.WALLET_NOT_FOUND);

      if (wallet.balance < amount) {
        throw new ErrorHandler(400, 'Insufficient wallet balance');
      }

      let updatedAmount;

      // Worked out here, not taken from the screen: a payment in another currency is converted at its rate
      if (currency !== existingBalance.currency) {
        const amountToDecrement = roundToTwo(amount / rateValue);
        updatedAmount = roundToTwo(existingBalance.amount - amountToDecrement);
      } else {
        updatedAmount = roundToTwo(existingBalance.amount - roundToTwo(Number(amount)));
      }

      const amountInDebtCurrency = currency !== existingBalance.currency ? roundToTwo(Number(amount) / rateValue) : roundToTwo(Number(amount));
      if (existingBalance.deliveryInvoiceId && !(amountInDebtCurrency > 0)) throw new ErrorHandler(400, 'المبلغ صغير جدًا بعد التحويل؛ راجع المبلغ وسعر الصرف');
      if (amountInDebtCurrency > Number(existingBalance.amount) + 0.000001) {
        throw new ErrorHandler(400, 'Payment exceeds the remaining debt balance');
      }

      // Ensure updatedAmount is never negative
      if (updatedAmount < 0) {
        updatedAmount = 0;
      }

      // Its own id, to keep on it the statement line made below (never taken from the request)
      const historyId = new mongoose.Types.ObjectId();
      const { statementId: _ignored, _id: _ignoredId, points: _points, paymentType: _type, redemptionId: _redemption, ...paymentFields } = req.body;
      let updateQuery = {
        $set: { amount: updatedAmount },
        $push: { "paymentHistory": { ...paymentFields, _id: historyId, amount: roundToTwo(Number(amount)), rate: rateValue, currency } },
      };

      if (updatedAmount === 0) {
        updateQuery.$set.status = 'waitingApproval';
      }

      // The wallet first, atomically and only if it still covers the payment; then the debt, only if
      // nobody paid it in between (two payments at the same moment cannot both go through)
      const deduct = roundToTwo(Number(amount));
      const deducted = await Wallets.findOneAndUpdate(
        { user: existingBalance.owner._id, currency, balance: { $gte: deduct } },
        { $inc: { balance: -deduct } },
        { new: true, session },
      );
      if (!deducted) throw new ErrorHandler(400, 'Insufficient wallet balance');
      await Wallets.updateOne({ _id: deducted._id, balance: deducted.balance }, { balance: roundToTwo(deducted.balance) }, { session });

      const balance = await Balance.findOneAndUpdate({ _id: id, amount: existingBalance.amount }, updateQuery, { new: true, session });
      if (!balance) {
        throw new ErrorHandler(409, 'This debt was just changed by someone else. Refresh and try again.');
      }

      const lastUserStatement = await UserStatement.find({ user: existingBalance.owner._id, currency }).sort({ _id: -1 }).limit(1).session(session);
      const previousTotal = Number(lastUserStatement[0]?.total || 0);
      const total = roundToTwo(previousTotal - deduct);

      const debtMessage = existingBalance.debtType === 'invoice'
        ? 'فاتورة'
        : existingBalance.debtType === 'receivedGoods'
          ? 'بضاعة مستلمة'
          : 'دين عام';

      const [debtStatement] = await UserStatement.create([{
        user: existingBalance.owner._id,
        createdBy: req.user,
        calculationType: '-',
        paymentType: 'wallet',
        createdAt,
        description: `${existingBalance?.order ? existingBalance?.order.orderId : ''} دفع دين لسداد قيمة (${debtMessage})`,
        amount: roundToTwo(Number(amount)),
        currency,
        total,
        ...(existingBalance.accountingKind === 'service_sale' && { serviceDebtSettlement: {
          debtCurrency: existingBalance.currency, paymentCurrency: currency,
          paymentPerDebtUnit: currency === existingBalance.currency ? 1 : rateValue,
        } }),
        note: `Payment for ${existingBalance?.debtType || ''} debt ${existingBalance?.order ? existingBalance?.order?.orderId : ''} #${balance.notes}`,
        attachments: files,
        actionType: 'wallet',
        ...(currency === 'LYD' && rateValue > 0 && { rate: rateValue }),
      }], { session });
      await Balance.updateOne({ _id: id, 'paymentHistory._id': historyId }, { $set: { 'paymentHistory.$.statementId': debtStatement._id } }, { session });

      if (existingBalance.order && existingBalance.debtType !== 'general') {
        const data = {
          createdBy: req.user,
          customer: existingBalance.owner._id,
          order: existingBalance.order._id,
          paymentType: 'wallet',
          receivedAmount: roundToTwo(Number(amount)),
          currency,
          createdAt,
          rate: rateValue || 0,
          note: `(Wallet was ${roundToTwo(previousTotal)} ${currency})`,
          category: existingBalance.debtType,
          statementId: debtStatement._id,
          ...(existingBalance.deliveryInvoiceId && {
            deliveryInvoiceId: existingBalance.deliveryInvoiceId,
            deliveryPackageId: existingBalance.deliveryPackageId,
            deliveryDebtId: existingBalance._id,
            list: [{ id: existingBalance.deliveryPackageId }],
          }),
        };
        await OrderPaymentHistory.create([data], { session });
      }
      await emitAccountingEvent('statement', debtStatement._id, { target: { balanceId: existingBalance._id } }, req.user, { session });
      if (existingBalance.deliveryInvoiceId) {
        const settings = await require('../accounting/services/periodLock').lockPeriod(session);
        if (settings?.liveEnabled) await require('../accounting/services/posting/operations').postStatement(debtStatement._id, { session, user: req.user, target: { balanceId: existingBalance._id } });
        await require('../utils/partialDelivery').refresh(existingBalance.deliveryInvoiceId, session);
      }

      return balance;
    });
    res.status(200).json(result);
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};


// The wallet line that took the money of a debt payment: kept on the payment since it was added;
// for older payments, the line whose accounting event names this debt, with the payment's amount,
// currency and date (one not already given back)
// The line belongs to the customer who paid, also when the debt followed its order to another one since.
const DEBT_PAYMENT_LINE_WINDOW_MS = 60 * 1000;
async function statementOfDebtPayment(debt, payment, session) {
  const { AccountingEvent } = require('../accounting/models');
  const givenBack = (line) => AccountingEvent.exists({ type: 'statement', 'payload.reverses': { $in: [line._id, String(line._id)] } }).session(session);
  if (payment.statementId) {
    const line = await UserStatement.findOne({ _id: payment.statementId, calculationType: '-' }).session(session);
    return line && !(await givenBack(line)) ? line : null;
  }
  const events = await AccountingEvent.find({ type: 'statement', 'payload.target.balanceId': { $in: [debt._id, String(debt._id)] } })
    .select('refId').session(session).lean();
  const time = new Date(payment.createdAt).getTime();
  const candidates = await UserStatement.find({
    _id: { $in: events.map((e) => e.refId) }, currency: payment.currency, calculationType: '-',
    createdAt: { $gte: new Date(time - DEBT_PAYMENT_LINE_WINDOW_MS), $lte: new Date(time + DEBT_PAYMENT_LINE_WINDOW_MS) },
  }).session(session);
  for (const line of candidates) {
    if (Math.abs(Number(line.amount) - Number(payment.amount)) > 0.001) continue;
    if (!(await givenBack(line))) return line;
  }
  return null;
}

// Cancels one payment recorded from the debts screen by mistake: the money goes back to the wallet
// with a "+" cancellation line that reverses the payment's entry exactly (as cancelling a wallet
// payment on an order does), the order payment it made is removed, and the debt is owed again.
module.exports.cancelDebtPayment = async (req, res, next) => {
  try {
    const { id, paymentId } = req.params;
    const result = await runInTransaction(async (session) => {
      const debt = await Balance.findById(id).session(session).populate('order', 'orderId');
      if (!debt) throw new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND);
      const payment = debt.paymentHistory.id(paymentId);
      if (!payment) throw new ErrorHandler(404, 'الدفعة غير موجودة في هذا الدين، ربما أُلغيت من قبل');
      if (debt.deliveryInvoiceId) throw new ErrorHandler(400, 'هذا متبقي فاتورة تسليم: ألغِ فاتورة التسليم نفسها حتى ترجع الدفعات والطرود معًا');
      if (debt.manualClosure?.closedAt || ['lost', 'canceled'].includes(debt.status)) {
        throw new ErrorHandler(400, 'هذا الدين أُغلق يدويًا وشُطب متبقيه؛ لا يمكن إلغاء دفعة منه');
      }
      if (await OrderPaymentHistory.exists({ 'debtPayments.historyId': payment._id }).session(session)) {
        throw new ErrorHandler(400, 'هذه الدفعة سُجلت من صفحة الطلبية؛ ألغِها من تبويب الدفعات في الطلبية');
      }
      await assertOpenPeriod(req.user, payment.createdAt, { session });

      if (payment.paymentType === 'points') {
        if (payment.fromOrder) throw new ErrorHandler(400, 'هذه النقاط استُعملت من صفحة الطلبية؛ ألغِها من نقاط الطلبية');
        if (!payment.redemptionId || !debt.order?._id) throw new ErrorHandler(400, 'لم يُعثر على النقاط الخاصة بهذه الدفعة؛ راجع المحاسب');
        // Gives the points back and, with them, puts the amount back on this debt (restoreDebtsOfRedemption)
        await require('../accounting/services/loyalty').cancelRedemption(
          { orderId: debt.order._id, redemptionId: payment.redemptionId, reason: `إلغاء دفعة دين بالنقاط ${debt.order.orderId || ''}`.trim() },
          { session, req, fromDebt: true },
        );
        const restored = await Balance.findById(debt._id).session(session);
        if (!restored || restored.paymentHistory.id(payment._id)) throw new ErrorHandler(409, 'تغيّر هذا الدين للتو. حدّث الصفحة وحاول مرة أخرى');
        const back = restored.amount;
        await Activities.create([{
          user: req.user,
          details: { path: '/balances', status: 'updated', type: 'debt', actionId: String(debt._id) },
          changedFields: [
            { label: 'Points payment cancelled', value: `${payment.points || Math.round(payment.amount * 100)} points (${payment.amount} USD)` },
            { label: 'Debt left', value: `${back} ${debt.currency}` },
          ],
        }], { session });
        return restored;
      }

      const line = await statementOfDebtPayment(debt, payment, session);
      if (!line) throw new ErrorHandler(400, 'لم يُعثر على حركة الخصم الخاصة بهذه الدفعة في كشف حساب العميل؛ راجع المحاسب');

      // Off the debt first, only while the payment is still on it: two cancellations cannot both go through
      const rate = Number(payment.rate) || 0;
      const backOnDebt = payment.currency === debt.currency ? Number(payment.amount) : (rate > 0 ? Number(payment.amount) / rate : 0);
      const amount = Math.min(Math.round((Number(debt.amount) + backOnDebt) * 100) / 100, Number(debt.initialAmount));
      const updated = await Balance.findOneAndUpdate(
        { _id: debt._id, 'paymentHistory._id': payment._id },
        {
          $set: { amount, ...(['waitingApproval', 'closed'].includes(debt.status) && amount > 0 && { status: 'open' }) },
          $pull: { paymentHistory: { _id: payment._id } },
        },
        { new: true, session },
      );
      if (!updated) throw new ErrorHandler(409, 'تغيّر هذا الدين للتو. حدّث الصفحة وحاول مرة أخرى');

      // Same steps as cancelling a wallet payment on an order; it also removes the order payment
      // this debt payment made (invoice and received goods debts of an order)
      const orderPayment = await OrderPaymentHistory.findOne({ statementId: line._id }).session(session).lean();
      const debtKind = debt.debtType === 'invoice' ? 'فاتورة' : debt.debtType === 'receivedGoods' ? 'بضاعة مستلمة' : 'دين عام';
      await require('../utils/helperApi').refundWalletPayment(req.user, {
        _id: orderPayment?._id || new mongoose.Types.ObjectId(),
        customer: line.user,
        currency: line.currency,
        receivedAmount: line.amount,
        rate,
        paymentType: 'wallet',
        statementId: line._id,
        order: orderPayment?.order,
        category: orderPayment?.category,
        list: orderPayment?.list,
      },
      `إلغاء دفعة دين (${debtKind}) ${debt.order?.orderId || ''} واسترجاع القيمة إلى المحفظة`.replace(/\s+/g, ' '),
      'Debt payment cancellation refund', session);

      await Activities.create([{
        user: req.user,
        details: { path: '/balances', status: 'updated', type: 'debt', actionId: String(debt._id) },
        changedFields: [
          { label: 'Payment cancelled', value: `${payment.amount} ${payment.currency}` },
          { label: 'Debt left', value: `${amount} ${debt.currency}` },
        ],
      }], { session });
      return updated;
    });
    res.status(200).json(result);
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

module.exports.updateCompanyBalance = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { historyPaymentId } = req.query;
    const { reference, isExist } = req.body;
    if (!isExist || !reference) {
      return next(new ErrorHandler(400, errorMessages.FIELDS_EMPTY));
    }

    // Construct the update query
    const filter = { _id: id };
    const update = {
      $set: {
        'paymentHistory.$[element].companyBalance.isExist': isExist,
        'paymentHistory.$[element].companyBalance.reference': reference,
      },
    };
    const options = {
      arrayFilters: [{ 'element._id': historyPaymentId }],
    };

    const balance = await Balance.updateOne(filter, update, options);
    if (!balance) return next(new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND));

    res.status(200).json(balance);
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(404, errorMessages.SERVER_ERROR));
  }
}

module.exports.searchForDebt = async (req, res, next) => {
  try {
    const { searchValue } = req.query;
    let query = [
      {
        $addFields: {
          'owner.fullName': { $concat: ['$owner.firstName', ' ', '$owner.lastName'] }
        }
      },
      {
        $match: {
          balanceType: 'debt',
          $or: [
            { 'order.orderId': { $regex: new RegExp(searchValue.toLowerCase(), 'i') } },
            { 'owner.customerId': { $regex: new RegExp(searchValue.toLowerCase(), 'i') } },
            { 'owner.phone': { $regex: new RegExp(searchValue.toLowerCase(), 'i') } },
            { 'owner.fullName': { $regex: new RegExp(searchValue.toLowerCase(), 'i') } }
          ]
        }
      }
    ];

    // populate user data
    query.unshift(
    {
      $lookup: {
        from: 'users',
        localField: 'owner',
        foreignField: '_id',
        as: 'owner'
      }
    },
    {
      $lookup: {
        from: 'orders',
        localField: 'order',
        foreignField: '_id',
        as: 'order'
      }
    },
    {
      $unwind: '$owner'
    },
    // Never the customer's password hash
    { $project: { 'owner.password': 0 } },
    {
      $unwind: {
        path: '$order',
        preserveNullAndEmptyArrays: true // Preserve documents if order is empty or missing
      }
    })

    query.push(
      {
        $group: {
          _id: '$owner',
          debts: { $push: '$$ROOT' } // Push each document into the debts array
        }
      },
      {
        $group: {
          _id: null,
          results: {
            $push: {
              $cond: {
                if: { $gt: [{ $size: '$debts' }, 1] },
                then: '$debts',
                else: { $arrayElemAt: ['$debts', 0] } // If only one debt, return it as an object
              }
            }
          }
        }
      },
      {
        $sort: {
          updatedAt: -1
        }
      },
      {
        $project: {
          _id: 0
        }
      }
    )
    let debts = (await Balance.aggregate(query))[0]?.results;
    debts = await Balance.populate(debts, [{ path: "owner" }, { path: "order" }, { path: "createdBy" }, { path: "manualClosure.closedBy", select: "firstName lastName" }, { path: "officeHistory.by", select: "firstName lastName" }]);
    await require('../accounting/services/reports/writeOffBalances').annotateDebts(debts);

    res.status(200).json(debts);
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(404, errorMessages.SERVER_ERROR));
  }
}

module.exports.checkDebtsByUser = async (req, res, next) => {
  try {
    const { customerId } = req.params;
    const debts = await Balance.aggregate([
      {
        $lookup: {
          from: 'users',
          localField: 'owner',
          foreignField: '_id',
          as: 'owner'
        }
      },
      {
        $unwind: '$owner'
      },
      // Never the customer's password hash
      { $project: { 'owner.password': 0 } },
      {
        $match: {
          status: 'open',
          'owner.customerId': customerId
        }
      }
    ])
    if (!debts) return next(new ErrorHandler(400, errorMessages.BALANCE_NOT_FOUND));

    res.status(200).json(debts);
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(404, errorMessages.SERVER_ERROR));
  }
}

module.exports.confirmDebt = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid debt id');
    const result = await runInTransaction(async (session) => {
      const debt = await Balance.findById(req.params.id).session(session);
      if (!debt) throw new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND);
      if (debt.balanceType !== 'debt' || debt.status !== 'waitingApproval' || Number(debt.amount) !== 0) {
        throw new ErrorHandler(400, 'Only a fully paid debt awaiting approval can be confirmed');
      }
      // Approval concerns the final settlement, which can be newer than the debt itself.
      const settlementDate = (debt.paymentHistory || []).reduce((latest, payment) => {
        return payment.createdAt && new Date(payment.createdAt) > new Date(latest) ? payment.createdAt : latest;
      }, debt.createdAt);
      await assertOpenPeriod(req.user, settlementDate, { session });
      debt.status = 'closed';
      await debt.save({ session });
      await Activities.create([{
        user: req.user,
        details: { path: '/balances', status: 'updated', type: 'debt', actionId: String(debt._id) },
        changedFields: [{ label: 'Settlement approval', changedFrom: 'waitingApproval', changedTo: 'closed' }],
      }], { session });
      return debt;
    });
    res.status(200).json(result);
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

// Move a debt to another office's follow-up (owner 2026-12-14). Nothing is posted: the entries
// already in the books keep the office they were posted with; the change is kept on the debt.
module.exports.changeDebtOffice = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid debt id');
    const office = String(req.body?.office || '').trim();
    if (!office) throw new ErrorHandler(400, 'اختر المكتب');
    if (!(await officeCodes()).includes(office)) throw new ErrorHandler(400, 'مكتب غير معروف');
    const result = await runInTransaction(async (session) => {
      const debt = await Balance.findOne({ _id: req.params.id, balanceType: 'debt' }).session(session);
      if (!debt) throw new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND);
      const from = debt.createdOffice;
      if (from === office) throw new ErrorHandler(400, 'الدين تابع لهذا المكتب أصلاً');
      debt.createdOffice = office;
      debt.officeHistory.push({ from, to: office, by: req.user._id, at: new Date() });
      await debt.save({ session });
      await Activities.create([{
        user: req.user,
        details: { path: '/balances', status: 'updated', type: 'debt', actionId: String(debt._id) },
        changedFields: [{ label: 'Debt office', changedFrom: from, changedTo: office }],
      }], { session });
      return debt;
    });
    res.status(200).json(result);
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

// Close a debt by hand when only a small remainder is left (e.g. 0.1$).
// The debt is marked closed and the remainder is written off into a new 'lost' debt with the same note.
// No money moves, so wallets and statements are untouched.
module.exports.closeDebtManually = async (req, res, next) => {
  try {
    const { id } = req.params;
    const note = String(req.body?.note || '').trim();
    if (!note) throw new ErrorHandler(400, errorMessages.FIELDS_EMPTY);
    const result = await runInTransaction(async (session) => {
      const existing = await Balance.findOne({ _id: id, balanceType: 'debt' }).session(session);
      if (!existing) throw new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND);
      // A delivery invoice's leftover is written off here: it carries its own package claim keys,
      // and the invoice is settled with it (owner 2026-12-02)
      if (existing.order && existing.debtType !== 'general' && !existing.deliveryInvoiceId) {
        throw new ErrorHandler(400, 'Order-linked debt is a reminder of its invoice claim; write it off from the customer invoice instead');
      }
      if (!['open', 'overdue'].includes(existing.status)) throw new ErrorHandler(400, errorMessages.BALANCE_NOT_CLOSABLE);
      const closedAt = new Date();
      await assertOpenPeriod(req.user, closedAt, { session });
      const writtenOffAmount = Math.round(Number(existing.amount || 0) * 100) / 100;
      if (!Number.isFinite(writtenOffAmount) || writtenOffAmount < 0) throw new ErrorHandler(400, 'Invalid remaining debt balance');
      existing.status = 'closed';
      existing.amount = 0;
      existing.manualClosure = { note, writtenOffAmount, closedAt, closedBy: req.user._id };
      // Save the original first to serialize payment, deletion and competing closures.
      await existing.save({ session });
      if (writtenOffAmount > 0) {
        const [lost] = await Balance.create([{
          balanceType: 'debt', status: 'lost', amount: writtenOffAmount, initialAmount: writtenOffAmount,
          currency: existing.currency, createdOffice: existing.createdOffice, debtType: existing.debtType,
          order: existing.order, owner: existing.owner, createdBy: req.user, notes: note, sourceBalance: existing._id,
        }], { session });
        existing.manualClosure.lostBalance = lost._id;
        await existing.save({ session });
        await emitAccountingEvent('balanceWriteOff', existing._id, {}, req.user, { session });
      }
      if (existing.deliveryInvoiceId) await require('../utils/partialDelivery').refresh(existing.deliveryInvoiceId, session);
      return existing;
    });
    res.status(200).json(result);
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

// Only debts without payments can be removed, including any linked written-off remainder.
module.exports.deleteBalance = async (req, res, next) => {
  try {
    const { id } = req.params;
    await runInTransaction(async (session) => {
      const balance = await Balance.findById(id).session(session).populate('owner', 'customerId');
      if (!balance) throw new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND);
      if (balance.deliveryInvoiceId) throw new ErrorHandler(400, 'ألغِ دين التسليم من فاتورة التسليم حتى تعكس الدفعات والطرود معًا');
      if (balance.paymentHistory?.length) throw new ErrorHandler(400, errorMessages.BALANCE_HAS_PAYMENTS);
      await assertOpenPeriod(req.user, balance.createdAt, { session });
      const lost = balance.manualClosure?.lostBalance
        ? await Balance.findById(balance.manualClosure.lostBalance).session(session) : null;
      if (lost?.paymentHistory?.length) throw new ErrorHandler(400, errorMessages.BALANCE_HAS_PAYMENTS);
      if (lost) await assertOpenPeriod(req.user, lost.createdAt, { session });
      await Balance.deleteOne({ _id: balance._id }, { session });
      await emitAccountingEvent('balanceDeleted', balance._id, {}, req.user, { session });
      if (lost) await Balance.deleteOne({ _id: lost._id }, { session });
      if (balance.sourceBalance) {
        await Balance.updateOne({ _id: balance.sourceBalance }, { $unset: { 'manualClosure.lostBalance': 1 } }, { session });
      }
      await Activities.create([{
        user: req.user,
        details: { path: '/balances', status: 'deleted', type: 'debt', actionId: String(balance._id) },
        changedFields: [
          { label: 'Customer', value: balance.owner?.customerId || String(balance.owner?._id || '') },
          { label: 'Amount', value: `${balance.initialAmount} ${balance.currency}` },
          { label: 'Status', value: balance.status }, { label: 'Notes', value: balance.notes },
        ],
      }], { session });
    });
    res.status(200).json({ success: true });
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

module.exports.getDebtOfUser = async (req, res, next) => {
  try {
    const { userId } = req.params;
    const debts = await Balance.find({ owner: userId, status: 'open' }).lean();
    await require('../accounting/services/reports/writeOffBalances').annotateDebts(debts);
    if (!debts) return next(new ErrorHandler(404, errorMessages.BALANCE_NOT_FOUND));

    res.status(200).json(debts);
  } catch (error) {
    console.log(error);
    return next(new ErrorHandler(404, errorMessages.SERVER_ERROR));
  }
}
