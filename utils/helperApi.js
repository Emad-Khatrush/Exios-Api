const { lockWalletOwner } = require('./walletLock');
// === Helper Functions ===
const Orders = require('../models/order');
const ErrorHandler = require('../utils/errorHandler');
const { errorMessages } = require('../constants/errorTypes');
const Inventory = require('../models/inventory');
const Wallet = require('../models/wallet');
const Invoices = require('../models/invoice');
const UserStatement = require('../models/userStatement');
const OrderPaymentHistory = require('../models/orderPaymentHistory');
const mongodb = require('mongodb');
const { emitAccountingEvent } = require('../accounting/services/events');
const { FEE_FIELDS } = require('./packageMeasures');

// Each fee a package carries is its own claim in accounting, keyed SHP:<order>:<package>:<suffix>
const FEE_KEYS = [{ field: 'domesticFee', suffix: 'DOM', label: 'رسوم النقل الداخلي' }, { field: 'customsFee', suffix: 'CUS', label: 'رسوم التخليص الجمركي' }];

const { ObjectId } = mongodb;

function validatePackages(selectedPackages) {
  if (!selectedPackages || !Array.isArray(selectedPackages) || selectedPackages.length === 0) {
    throw new ErrorHandler(400, 'No packages selected');
  }
}

// Paying up to this many USD short of (or over) the total is accepted to absorb rounding
const PAYMENT_TOLERANCE_USD = 2;
const BALANCE_EPSILON = 0.001;

const roundToTwo = (num) => Math.round(num * 100) / 100;

const toAmount = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
};

// Returns the payment as clean numbers so later steps never work with strings or NaN
// allowZero: the caller checks afterwards that nothing was owed (free packages, owner's offer)
function validatePayment(payment, { allowZero = false } = {}) {
  if (!payment || typeof payment !== 'object') {
    throw new ErrorHandler(400, 'Payment details are missing');
  }

  const amountUSD = toAmount(payment.amountUSD || 0);
  const amountLYD = toAmount(payment.amountLYD || 0);

  if ([amountUSD, amountLYD].some(Number.isNaN)) {
    throw new ErrorHandler(400, 'Payment amounts must be numbers');
  }
  if (amountUSD < 0 || amountLYD < 0) {
    throw new ErrorHandler(400, 'Payment amounts cannot be negative');
  }
  if (amountLYD === 0 && amountUSD === 0 && !allowZero) {
    throw new ErrorHandler(400, 'Payment amount cannot be zero');
  }

  return { amountUSD: roundToTwo(amountUSD), amountLYD: roundToTwo(amountLYD) };
}

// The rate is never taken from the client. USD only: 0. LYD only: LYD / total.
// Both: USD is taken first and the LYD pays the rest, so rate = LYD / (total - USD).
function calculateRate(amountUSD, amountLYD, totalCost) {
  if (amountLYD <= 0) return 0;
  const remainingUSD = roundToTwo(totalCost - amountUSD);
  if (remainingUSD <= 0) return 0;
  return Math.round((amountLYD / remainingUSD) * 10000) / 10000;
}

// The day a delivery is recorded on (owner 2026-11-28): today unless an admin picks an earlier day,
// then the wallet deduction, the payments, the invoice and any debt carry that moment. null = now,
// as before. A closed accounting period is still the owner's alone (assertOpenPeriod).
async function deliveryMoment(user, value, { session } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new ErrorHandler(400, 'تاريخ التسليم غير صالح');
  const { toDay } = require('../accounting/services/dates');
  const now = new Date();
  if (toDay(at) > toDay(now)) throw new ErrorHandler(400, 'لا يمكن التسليم بتاريخ لاحق لليوم');
  if (toDay(at) === toDay(now)) return null;
  if (!user?.roles?.isAdmin) throw new ErrorHandler(403, 'التسليم بتاريخ سابق للأدمن فقط');
  await require('../accounting/services/periodGuard').assertOpenPeriod(user, at, { session });
  return at;
}

function withCalculatedRate(payment, totalCost) {
  const rate = calculateRate(payment.amountUSD, payment.amountLYD, totalCost);
  if (payment.amountLYD > 0 && rate <= 0) {
    throw new ErrorHandler(400, 'The USD payment already covers the total, remove the LYD amount');
  }
  return { ...payment, rate };
}

// Reads every selected package from the database instead of trusting the cost sent by the
// client, and refuses packages that are already received, cancelled, or belong to someone else.
// The transport fee to another office is charged in the currency it was set in (spec v8). With
// feeMode 'separate' (the default) a fee in dinars is paid from the dinar wallet on its own, beside
// the shipping; with 'usd' it is converted at today's rate and paid with the shipping. Either way
// its dollar value is refreshed at today's rate first, so the books and the wallet agree.
// payFees false (owner 2026-11-28): the shipping only; the fees stay owed on their own claims and
// are paid later from the order (utils/packageFees.js)
// feeRate: the dinars per dollar the staff typed to pay the dinar fees in dollars (feeMode 'usd'),
// instead of the settings' rate; never below the lowest rate allowed for a wallet payment
async function loadDeliverablePackages(customerId, selectedPackages, { feeMode = 'separate', session, payFees = true, feeRate } = {}) {
  const seen = new Set();
  const packages = [];
  const feesLYD = [];
  let todayRate = null;
  if (feeRate !== undefined && feeRate !== null && feeRate !== '') {
    const typed = Number(feeRate);
    if (!(typed > 0) || !Number.isFinite(typed)) throw new ErrorHandler(400, 'اكتب سعر صرف صحيحًا لتحويل الرسوم إلى الدولار');
    const limits = await require('../accounting/services/walletRate').lydRateLimits(new Date());
    if (limits && typed < limits.minimum - 1e-9) throw new ErrorHandler(400, `سعر صرف الرسوم أقل من المسموح. سعر المحاسب ${limits.rate}، وأقل سعر ${limits.minimum}.`);
    if (feeMode === 'usd') todayRate = Math.round(typed * 10000) / 10000;
  }

  for (const selected of selectedPackages) {
    const packageId = String(selected?.id || '');
    if (!packageId || seen.has(packageId)) continue;
    seen.add(packageId);

    const order = await Orders.findOne({ orderId: selected.orderId, user: customerId, isCanceled: { $ne: true } }).session(session);
    const item = order?.paymentList?.id(packageId);
    if (!item) {
      throw new ErrorHandler(400, `Package ${selected?.trackingNumber || packageId} was not found for this customer`);
    }
    if (item.status?.received) {
      throw new ErrorHandler(400, `Package ${item.deliveredPackages?.trackingNumber || packageId} was already delivered`);
    }
    if (item.deliveredPackages?.compensation?.closed) {
      throw new ErrorHandler(400, `Package ${item.deliveredPackages?.trackingNumber || packageId} was compensated and closed`);
    }

    const weight = Number(item.deliveredPackages?.weight?.total || 0);
    const exiosPrice = Number(item.deliveredPackages?.exiosPrice || 0);
    // The fees beside the shipping: transport to another office and customs clearance (same rules)
    let feeUSD = 0;
    const feesOf = {};
    for (const field of payFees ? FEE_FIELDS : []) {
      const fee = item.deliveredPackages?.[field];
      if (!(Number(fee?.amount) > 0)) continue;
      feesOf[field] = fee;
      if (fee.currency === 'LYD') {
        if (todayRate === null) {
          const ExchangeRate = require('../models/exchangeRate');
          todayRate = Number((await ExchangeRate.findOne({ fromCurrency: 'usd' }).session(session).lean())?.rate) || 0;
          if (!todayRate) throw new ErrorHandler(400, 'No dinar rate in the settings to price the package fees');
        }
        const usd = roundToTwo(Number(fee.amount) / todayRate);
        if (usd !== Number(fee.usd)) {
          await Orders.updateOne({ _id: order._id, 'paymentList._id': item._id }, { $set: { [`paymentList.$.deliveredPackages.${field}.usd`]: usd } }, { session });
        }
        if (feeMode === 'usd') feeUSD += usd;
        else feesLYD.push({ packageId, orderId: order.orderId, orderMongoId: order._id, trackingNumber: item.deliveredPackages?.trackingNumber || '', amount: Number(fee.amount), rate: todayRate, field });
      } else {
        feeUSD += Number(fee.amount);
      }
    }
    // usd: the fee's dollar value at this delivery, so the invoice shows the fees apart from the shipping
    const feeView = (fee) => (fee ? {
      amount: Number(fee.amount), currency: fee.currency || 'USD', paidIn: fee.currency === 'LYD' && feeMode !== 'usd' ? 'LYD' : 'USD',
      usd: fee.currency === 'LYD' ? roundToTwo(Number(fee.amount) / todayRate) : Number(fee.amount),
    } : undefined);

    packages.push({
      ...selected,
      deliveryInvoiceId: undefined,
      // Never what the client sent: set below from the ledger
      pointsUsd: undefined,
      feeOnly: false,
      feeField: undefined,
      id: packageId,
      orderId: order.orderId,
      trackingNumber: item.deliveredPackages?.trackingNumber || '',
      weight,
      measureUnit: item.deliveredPackages?.weight?.measureUnit || '',
      exiosPrice,
      boxesCount: item.deliveredPackages?.boxesCount || '',
      locationPlace: item.deliveredPackages?.locationPlace || '',
      // The fees: in dollars with the shipping, or in dinars each on its own (feesLYD)
      domesticFee: feeView(feesOf.domesticFee),
      customsFee: feeView(feesOf.customsFee),
      // A fee in dinars is paid on its own from the dinar wallet
      separateFee: Object.values(feesOf).some((fee) => fee.currency === 'LYD' && feeMode !== 'usd'),
      // What the shipping payment pays: the shipping, then the fees paid with it in dollars
      payKeys: Object.keys(feesOf).length ? [
        `SHP:${order._id}:${packageId}`,
        ...FEE_KEYS.filter(({ field }) => feesOf[field] && !(feesOf[field].currency === 'LYD' && feeMode !== 'usd')).map(({ suffix }) => `SHP:${order._id}:${packageId}:${suffix}`),
      ] : undefined,
      cost: Number((weight * exiosPrice + feeUSD).toFixed(2)),
      // Kept to take off what loyalty points already paid on the shipping (below)
      orderMongoId: order._id,
      shippingUSD: Number((weight * exiosPrice).toFixed(2)),
      feeUSD,
    });
  }

  if (packages.length === 0) {
    throw new ErrorHandler(400, 'No packages selected');
  }

  // Points already paid on a package's shipping claim SHP:<order>:<package> (net of what came back)
  // are not asked again: the shipping is reduced by them, never below zero; the fees never are
  const paidWithPoints = await require('../accounting/services/loyalty').pointsPaidOnPackages(
    packages.map((pkg) => ({ orderId: pkg.orderMongoId, packageId: pkg.id })), session);
  for (const pkg of packages) {
    const pointsUsd = roundToTwo(Math.min(paidWithPoints.get(pkg.id) || 0, pkg.shippingUSD));
    if (pointsUsd > 0) {
      pkg.pointsUsd = pointsUsd;
      pkg.cost = Number((pkg.shippingUSD - pointsUsd + pkg.feeUSD).toFixed(2));
    }
    delete pkg.orderMongoId;
    delete pkg.shippingUSD;
    delete pkg.feeUSD;
  }

  const totalCost = roundToTwo(packages.reduce((sum, pkg) => sum + pkg.cost, 0));
  const totalFeeLYD = roundToTwo(feesLYD.reduce((sum, f) => sum + f.amount, 0));
  return { packages, totalCost, feesLYD, totalFeeLYD };
}

// Points sent with a delivery (owner's decision: they are part of the payment, not a step before
// it). Redeemed in the delivery's own transaction, before the packages are priced, on the selected
// packages' shipping claims (same cap, balance and owed checks): the delivery then collects only the
// rest, and any later failure rolls the points back with it. Returns the points used (0: none).
async function redeemDeliveryPoints(customerId, selectedPackages, points, { session, req } = {}) {
  if (!(points > 0)) return 0;
  const packageIds = [...new Set((selectedPackages || []).map((pkg) => String(pkg?.id || '')).filter(Boolean))];
  await require('../accounting/services/loyalty').redeemPackages({ userId: customerId, packageIds, points }, { session, req });
  return points;
}

// Claim packages before any wallet movement. A competing transaction conflicts and retries,
// then sees the package already received instead of charging it again.
async function claimPackagesForDelivery(customerId, selectedPackages, session, at = null) {
  for (const selected of selectedPackages) {
    const claimed = await Orders.updateOne({
      orderId: selected.orderId,
      user: customerId,
      isCanceled: { $ne: true },
      unsureOrder: { $ne: true },
      paymentList: { $elemMatch: { _id: new ObjectId(selected.id), 'status.received': { $ne: true } } },
    }, { $set: { 'paymentList.$.status.received': true, 'paymentList.$.shippingRecognitionFrom': at || new Date() } }, { session });
    if (claimed.modifiedCount !== 1) {
      throw new ErrorHandler(409, `Package ${selected.trackingNumber || selected.id} was already delivered. Refresh and try again.`);
    }
  }
}

async function getUserWalletMap(userId, session) {
  const wallets = await Wallet.find({ user: userId }).session(session);
  const map = {};
  wallets.forEach(w => map[w.currency] = w.balance);
  return map;
}

function truncateToTwo(num) {
  return Math.trunc(num * 100) / 100;
}

function checkSufficientFunds(walletMap, payment, totalCost, totalFeeLYD = 0) {
  const { amountUSD, amountLYD, rate } = payment;
  if (amountLYD + totalFeeLYD > (walletMap['LYD'] || 0) + BALANCE_EPSILON) {
    throw new ErrorHandler(400, totalFeeLYD
      ? `محفظة الدينار لا تكفي: المطلوب ${roundToTwo(amountLYD + totalFeeLYD)} LYD (رسوم النقل/التخليص ${totalFeeLYD} LYD${amountLYD ? ` + دفعة الشحن ${amountLYD} LYD` : ''}) والمتاح ${roundToTwo(walletMap['LYD'] || 0)} LYD. أودع الدينار في محفظة العميل أولًا.`
      : 'Balance not enough for LYD payment');
  }

  if (amountUSD > (walletMap['USD'] || 0) + BALANCE_EPSILON) {
    throw new ErrorHandler(400, 'Balance not enough for USD payment');
  }
  if (amountLYD > (walletMap['LYD'] || 0) + BALANCE_EPSILON) {
    throw new ErrorHandler(400, 'Balance not enough for LYD payment');
  }

  // Convert the LYD being paid, not the whole LYD wallet
  const convertedLYDToUSD = amountLYD > 0 ? roundToTwo(amountLYD / rate) : 0;
  const coveredUSD = roundToTwo(amountUSD + convertedLYDToUSD);

  if (coveredUSD < totalCost - PAYMENT_TOLERANCE_USD) {
    throw new ErrorHandler(400, `Payment covers $${coveredUSD} but the packages cost $${totalCost}`);
  }
  if (coveredUSD > totalCost + PAYMENT_TOLERANCE_USD) {
    throw new ErrorHandler(400, `Payment of $${coveredUSD} is more than the packages cost ($${totalCost})`);
  }
}

// How a payment is spread over the packages, in their order: dollars first, then dinars at the
// payment's rate; the last package takes whatever is left (rounding). Pure, so a delivery split
// into batches pays each package exactly what one single delivery would have.
function allocatePayment(selectedPackages, payment) {
  let remainingLYD = +(payment.amountLYD || 0);
  let remainingUSD = +(payment.amountUSD || 0);
  const rate = +(payment.rate || 0);

  // Stop immediately if LYD is needed but rate is 0
  if (remainingLYD > 0 && rate <= 0) {
    throw new ErrorHandler(400, 'Exchange rate is required for LYD payments');
  }

  return selectedPackages.map((pkg, i) => {
    if (!pkg) return { usd: 0, lyd: 0 };
    const pkgCost = +(pkg.cost || 0);
    const isLast = i === selectedPackages.length - 1;

    let usdToDeduct = 0;
    let lydToDeduct = 0;

    if (isLast) {
      usdToDeduct = remainingUSD;
      lydToDeduct = remainingLYD;
    } else {
      if (pkgCost <= 0) return { usd: 0, lyd: 0 };

      usdToDeduct = Math.min(remainingUSD, pkgCost);
      const stillOwedUSD = +(pkgCost - usdToDeduct).toFixed(2);

      // Only calculate LYD if there is a debt and a valid rate
      if (stillOwedUSD > 0 && rate > 0) {
        const lydNeeded = +(stillOwedUSD * rate).toFixed(2);
        lydToDeduct = Math.min(remainingLYD, lydNeeded);
      }
    }

    const usd = usdToDeduct > 0 ? +usdToDeduct.toFixed(2) : 0;
    const lyd = lydToDeduct > 0 ? +lydToDeduct.toFixed(2) : 0;
    if (usd > 0) remainingUSD = +(remainingUSD - usdToDeduct).toFixed(2);
    if (lyd > 0) remainingLYD = +(remainingLYD - lydToDeduct).toFixed(2);
    return { usd, lyd };
  });
}

// Takes each package's share from the wallets (see allocatePayment)
async function payAllocations(req, res, next, id, selectedPackages, allocations, rate, session) {
  for (let i = 0; i < selectedPackages.length; i++) {
    const pkg = selectedPackages[i];
    const { usd, lyd } = allocations[i] || {};
    if (!pkg) continue;
    if (usd > 0) await useWalletBalance(req, res, next, id, pkg, usd, 'USD', rate, false, session);
    // Safeguard: Ensure rate is not 0 before calling LYD deduction
    if (lyd > 0) await useWalletBalance(req, res, next, id, pkg, lyd, 'LYD', rate > 0 ? rate : 1, false, session);
  }
}

async function processPackagesPayment(req, res, next, id, selectedPackages, payment, { session } = {}) {
  const allocations = allocatePayment(selectedPackages, payment);
  await payAllocations(req, res, next, id, selectedPackages, allocations, +(payment.rate || 0), session);
}

async function useWalletBalance(req, res, next, id, pkg, amount, currency, rate, isLast, session) {
  try {
    // Rounded, not truncated: Math.trunc(1.13 * 100) / 100 gives 1.12
    const amountToDeduct = roundToTwo(amount);

    // Deduct atomically and only if the balance covers it, so two requests at once
    // cannot both spend the same money (it used to be read, subtracted, then clamped to 0)
    const wallet = await Wallet.findOneAndUpdate(
      { user: id, currency, balance: { $gte: amountToDeduct - BALANCE_EPSILON } },
      { $inc: { balance: -amountToDeduct } },
      { new: true, session }
    );
    if (!wallet) throw new ErrorHandler(400, `Balance not enough for ${currency} payment`);
    await Wallet.updateOne({ _id: wallet._id, balance: wallet.balance }, { balance: Math.max(0, roundToTwo(wallet.balance)) }, { session });

    // FIX: Handle cases where there is no previous statement for this currency
    const lastUserStatement = await UserStatement.find({ user: id, currency }).sort({ _id: -1 }).limit(1).session(session);
    
    // SAFE ACCESS: If no statement exists, previousTotal is 0
    const previousTotal = lastUserStatement.length > 0 ? Number(lastUserStatement[0].total || 0) : 0;
    const statementTotal = roundToTwo(previousTotal - amountToDeduct);

    // A delivery recorded on an earlier day (deliveryMoment) dates its deduction and payment with it
    const at = req?.deliveryAt || new Date();
    const statementData = {
      user: id,
      createdBy: req.user,
      calculationType: '-',
      paymentType: 'wallet',
      createdAt: at,
      description: pkg?.feeOnly ? `${(FEE_KEYS.find((f) => f.field === pkg.feeField) || FEE_KEYS[0]).label} ${pkg?.trackingNumber || ''}` : `تم دفع قيمة الشحن ${pkg?.trackingNumber || ''}`,
      amount: amountToDeduct,
      currency,
      total: statementTotal,
      note: `${pkg?.orderId || ''}`,
      actionType: 'wallet',
      ...(currency === 'LYD' && Number(rate) > 0 && { rate: Number(rate) }),
    };
    const userStatement = session
      ? (await UserStatement.create([statementData], { session }))[0]
      : await UserStatement.create(statementData);

    const order = await Orders.findOne({ orderId: pkg.orderId }).session(session).populate('user');
    if (order) {
      const paymentData = {
        createdBy: req.user,
        customer: order.user ? order.user._id : id,
        order: order._id,
        paymentType: 'wallet',
        receivedAmount: amountToDeduct,
        currency,
        createdAt: at,
        rate: Number(rate) || 0,
        category: 'receivedGoods',
        list: [pkg],
        note: `(Prev Balance: ${previousTotal} ${currency})`,
        statementId: userStatement._id,
        ...(pkg.deliveryInvoiceId && { deliveryInvoiceId: pkg.deliveryInvoiceId, deliveryPackageId: pkg.id }),
      };
      if (session) await OrderPaymentHistory.create([paymentData], { session });
      else await OrderPaymentHistory.create(paymentData);
    }
    const target = pkg?.feeOnly
      ? { arKeys: [`SHP:${order?._id}:${pkg.id}:${(FEE_KEYS.find((f) => f.field === pkg.feeField) || FEE_KEYS[0]).suffix}`] }
      : pkg?.payKeys ? { arKeys: pkg.payKeys } : { orderId: order?._id, packageIds: [pkg?.id].filter(Boolean) };
    await emitAccountingEvent('statement', userStatement._id, { target }, req.user, { session });
    if (session) {
      const settings = await require('../accounting/services/periodLock').lockPeriod(session);
      if (settings?.liveEnabled) await require('../accounting/services/posting/operations').postStatement(userStatement._id, { session, user: req.user, target });
    }

    return userStatement;
  } catch (error) {
    console.error(`🔥 Currency Switch Error (${currency}):`, error.message);
    // Keep MongoDB error labels so withTransaction can retry write conflicts.
    throw error;
  }
}

// The transport fees in dinars, each paid from the dinar wallet on its own (spec v8)
async function payFeesLYD(req, res, next, id, feesLYD, session) {
  for (const fee of feesLYD || []) {
    await useWalletBalance(req, res, next, id, { id: fee.packageId, orderId: fee.orderId, trackingNumber: fee.trackingNumber, feeOnly: true, feeField: fee.field }, fee.amount, 'LYD', fee.rate, false, session);
  }
}

async function updateOrderStatuses(selectedPackages, session, at = null) {
  for (const selected of selectedPackages) {
    const order = await Orders.findOne({ orderId: selected.orderId }).session(session);
    const item = order.paymentList.id(selected.id);

    if (item) {
      item.status.received = true;
    }

    const activities = order.activity || [];
    activities.push({
      country: order.placedAt === 'tripoli' ? 'مكتب طرابلس' : 'مكتب بنغازي',
      createdAt: at || new Date(),
      description: `تم استلام العميل الطرد ${item?.deliveredPackages?.trackingNumber} بنجاح`,
    });
    order.activity = activities;

    // A package closed after a compensation is done with, as if delivered
    const notReceived = order.paymentList.filter(pkg => !pkg.status.received && !pkg.deliveredPackages?.compensation?.closed);

    if (notReceived.length === 0) {
      order.orderStatus = order.isPayment ? 5 : 4;
      order.isFinished = true;
    } else if (notReceived.some(pkg => pkg.status.arrivedLibya)) {
      order.orderStatus = order.isPayment ? 4 : 3;
    } else if (notReceived.some(pkg => pkg.status.arrived)) {
      order.orderStatus = order.isPayment ? 3 : 2;
    }
    // Otherwise some packages have not even reached the warehouse yet: the order is not
    // finished (it used to be marked finished here) and its status stays as it is.

    await order.save({ session });
  }
}

// One package line of a delivery invoice
const invoiceItem = (pkg) => ({
  packageId: pkg?.id,
  trackingNumber: pkg?.trackingNumber,
  weight: {
    total: pkg?.weight,
    measureUnit: pkg?.measureUnit
  },
  boxesCount: pkg?.boxesCount || '-',
  cost: pkg?.cost || 0,
  exiosPrice: pkg?.exiosPrice || 0,
  orderId: pkg?.orderId,
  ...(pkg?.domesticFee && { domesticFee: pkg.domesticFee }),
  ...(pkg?.customsFee && { customsFee: pkg.customsFee }),
  // The part of the shipping loyalty points paid before the delivery (cost is what was left to pay)
  ...(pkg?.pointsUsd > 0 && { pointsUsd: pkg.pointsUsd }),
});

// What loyalty points paid on a delivery's packages, in dollars
const pointsUsdOf = (packages) => roundToTwo((packages || []).reduce((sum, pkg) => sum + (Number(pkg?.pointsUsd) || 0), 0));

async function createInvoice(user, customerId, selectedPackages, payment, totalCost, session, at = null) {
  const latestInvoice = await Invoices.findOne({})
    .sort({ referenceId: -1 })
    .select('referenceId')
    .session(session)
    .lean();

  const nextReferenceId = latestInvoice?.referenceId ? latestInvoice.referenceId + 1 : 1;

  const invoice = {
    referenceId: nextReferenceId,
    createdBy: user,
    customer: customerId,
    attachments: [],
    paymentType: 'shipment',
    total: totalCost,
    currency: 'USD',
    amountUSD: payment.amountUSD || 0,
    amountLYD: payment.amountLYD || 0,
    rate: payment.rate || 0,
    list: selectedPackages.map(invoiceItem),
    // Cancelling finds the invoice's payments by time, so it carries the same moment as they do
    ...(at && { createdAt: at }),
  };
  // total is what was left to pay; pointsUsd what loyalty points paid on the shipping before
  const pointsUsd = pointsUsdOf(selectedPackages);
  if (pointsUsd > 0) invoice.pointsUsd = pointsUsd;

  if (session) return (await Invoices.create([invoice], { session }))[0];
  return Invoices.create(invoice);
}

async function cleanUpInventory(selectedPackages, session) {
  // Mongoose's query builder (Model.updateMany included) silently no-ops
  // this $pull on real warehouse documents - the raw driver, bypassing it
  // entirely, is the only reliable way to actually remove the array element
  // (see the same fix and comment in controllers/inventory.js).
  await Inventory.collection.updateMany(
    { inventoryType: 'warehouseInventory' },
    {
      $pull: {
        orders: {
          $or: [
            { "paymentList._id": { $in: selectedPackages.map(p => p.id) } },
            { "paymentList._id": { $in: selectedPackages.map(p => new ObjectId(p.id)) } }
          ]
        }
      }
    }, { session }
  );
}

// The wallet line a wallet payment took its money with. Payments saved before the link existed
// are matched as the historical migration matches them: same customer, currency and amount, a
// deduction within 10 minutes. Cancelling then reverses that line's entry exactly.
async function statementOfPayment(payment, session) {
  if (payment?.statementId) return payment.statementId;
  if (!payment || payment.paymentType !== 'wallet') return undefined;
  const time = new Date(payment.createdAt).getTime();
  const candidates = await UserStatement.find({
    user: payment.customer?._id || payment.customer, currency: payment.currency, calculationType: '-',
    createdAt: { $gte: new Date(time - 10 * 60 * 1000), $lte: new Date(time + 10 * 60 * 1000) },
  }).select('amount createdAt').session(session).lean();
  const match = candidates
    .filter((s) => Math.abs(Number(s.amount) - Number(payment.receivedAmount)) < 0.011)
    .sort((a, b) => Math.abs(new Date(a.createdAt).getTime() - time) - Math.abs(new Date(b.createdAt).getTime() - time))[0];
  return match?._id;
}

// Same steps as cancelling a wallet payment on an order: money back to the wallet,
// a "+" cancellation statement, then the payment record is removed
async function refundWalletPayment(user, payment, description, note, session, { postNow = false } = {}) {
  await lockWalletOwner(payment.customer, session);
  const reverses = await statementOfPayment(payment, session);
  const amount = roundToTwo(Number(payment.receivedAmount || 0));
  const customerId = payment.customer;
  const { currency } = payment;

  const wallet = await Wallet.findOneAndUpdate(
    { user: customerId, currency },
    { $inc: { balance: amount } },
    { new: true, session }
  );
  if (wallet) {
    await Wallet.updateOne({ _id: wallet._id, balance: wallet.balance }, { balance: roundToTwo(wallet.balance) }, { session });
  } else {
    await Wallet.create([{ user: customerId, currency, balance: amount }], { session });
  }

  const lastUserStatement = await UserStatement.find({ user: customerId, currency }).sort({ _id: -1 }).limit(1).session(session);
  const previousTotal = lastUserStatement.length > 0 ? Number(lastUserStatement[0].total || 0) : 0;

  const refundData = {
    user: customerId,
    createdBy: user,
    calculationType: '+',
    paymentType: 'wallet',
    createdAt: new Date(),
    description,
    amount,
    currency,
    total: roundToTwo(previousTotal + amount),
    note,
    // The payment's own rate: the amount given back is worth what the payment counted for
    ...(Number(payment.rate) > 0 && currency !== 'USD' && { rate: Number(payment.rate) }),
    actionType: 'cancellation',
  };
  const refundStatement = session
    ? (await UserStatement.create([refundData], { session }))[0]
    : await UserStatement.create(refundData);

  await emitAccountingEvent('statement', refundStatement._id, {
    reverses,
    target: { orderId: payment.order, category: payment.category, packageIds: (payment.list || []).map((p) => p?.id || p?._id).filter(Boolean) },
  }, user, { session });
  if (payment.deliveryInvoiceId || postNow) {
    const settings = await require('../accounting/services/periodLock').lockPeriod(session);
    if (settings?.liveEnabled) await require('../accounting/services/posting/operations').postStatement(refundStatement._id, { session, user, reverses });
  }
  await OrderPaymentHistory.deleteOne({ _id: payment._id }, { session });
  return amount;
}

// The delivery creates the payments a moment before the invoice itself
const INVOICE_PAYMENT_WINDOW_MS = 15 * 60 * 1000;

// The delivery invoice a shipping payment belongs to (the same match cancelInvoicePackages makes),
// or null. Such a payment is given back only by cancelling its invoice: deleting it alone would
// leave the invoice saying the package was paid and handed over.
async function deliveryInvoiceOf(payment, orderNumber, session) {
  if (!payment || payment.category !== 'receivedGoods' || payment.paymentType !== 'wallet' || !orderNumber) return null;
  if (payment.deliveryInvoiceId) return Invoices.findOne({ _id: payment.deliveryInvoiceId, isCanceled: { $ne: true } }).session(session || null).lean();
  const time = new Date(payment.createdAt).getTime();
  const invoices = await Invoices.find({
    isCanceled: { $ne: true },
    'list.orderId': orderNumber,
    createdAt: { $gte: new Date(time - 60 * 1000), $lte: new Date(time + INVOICE_PAYMENT_WINDOW_MS) },
  }).select('referenceId list createdAt').session(session || null).lean();
  const ids = new Set((payment.list || []).map((p) => String(p?.id || p?._id || '')).filter(Boolean));
  const tracking = new Set((payment.list || []).map((p) => p?.trackingNumber).filter(Boolean));
  return invoices.find((invoice) => (invoice.list || []).some((pkg) => pkg.orderId === orderNumber
    && (ids.has(String(pkg.packageId || '')) || (pkg.trackingNumber && tracking.has(pkg.trackingNumber))))) || null;
}

async function cancelInvoicePackages(user, invoice, session) {
  const refunded = { USD: 0, LYD: 0 };
  const packages = [];
  const invoiceTime = new Date(invoice.createdAt).getTime();

  for (const pkg of invoice.list || []) {
    const summary = { trackingNumber: pkg.trackingNumber, orderId: pkg.orderId, refunds: [], statusUpdated: false };
    const order = await Orders.findOne({ orderId: pkg.orderId }).session(session);

    if (order) {
      const packageId = String(pkg.packageId || '');
      const payments = invoice.partialDelivery ? [] : await OrderPaymentHistory.find({
        order: order._id,
        category: 'receivedGoods',
        paymentType: 'wallet',
        createdAt: { $gte: new Date(invoiceTime - INVOICE_PAYMENT_WINDOW_MS), $lte: new Date(invoiceTime + 60 * 1000) },
        $or: [
          { 'list.id': packageId },
          ...(ObjectId.isValid(packageId) ? [{ 'list.id': new ObjectId(packageId) }] : []),
          ...(pkg.trackingNumber ? [{ 'list.trackingNumber': pkg.trackingNumber }] : []),
        ],
      }).session(session);

      if (invoice.partialDelivery) {
        summary.refunds = await require('./partialDelivery').cancelPackage(user, invoice, pkg, session);
        for (const refund of summary.refunds) refunded[refund.currency] = roundToTwo((refunded[refund.currency] || 0) + refund.amount);
      }

      for (const payment of payments) {
        await require('../accounting/services/posting/paymentReturn').assertReturnsStayCovered({
          orderId: order._id, category: 'receivedGoods', currency: payment.currency, removing: Number(payment.receivedAmount || 0),
        }, session);
        const amount = await refundWalletPayment(
          user,
          payment,
          `إلغاء الفاتورة رقم #0${invoice.referenceId} واسترجاع قيمة شحن ${pkg.trackingNumber || ''} إلى المحفظة`,
          `Invoice #0${invoice.referenceId} cancellation ${pkg.orderId || ''}`,
          session,
          { postNow: true }
        );
        refunded[payment.currency] = roundToTwo((refunded[payment.currency] || 0) + amount);
        summary.refunds.push({ currency: payment.currency, amount });
      }

      // Back to "arrived in Libya, not received" so it shows again in ready for pickup
      const item = packageId ? order.paymentList.id(packageId) : null;
      if (item) {
        item.status.arrivedLibya = true;
        item.status.received = false;
        item.shippingRecognitionFrom = undefined;
        if (invoice.partialDelivery) {
          item.creditDeliveryInvoiceId = undefined;
          item.status.paid = false;
        }
        summary.statusUpdated = true;
      }

      order.activity = [
        ...(order.activity || []),
        {
          country: order.placedAt === 'tripoli' ? 'مكتب طرابلس' : 'مكتب بنغازي',
          createdAt: new Date(),
          description: `تم إلغاء استلام الطرد ${pkg.trackingNumber || ''} (إلغاء الفاتورة رقم #0${invoice.referenceId})`,
        },
      ];
      // "وصلت البضائع" step
      order.orderStatus = order.isPayment ? 4 : 3;
      order.isFinished = false;
      await order.save({ session });
    }

    packages.push(summary);
  }

  return { refundedUSD: refunded.USD, refundedLYD: refunded.LYD, packages };
}

async function isNewCustomer(userId) {
  try {
    // Count orders that match your condition
    const count = await Orders.countDocuments({
      user: userId,
      isShipment: true,
      isPayment: false,
      unsureOrder: false
    });

    // No orders at all OR only one matching order => new customer
    if (count <= 1) {
      return true;
    }

    // More than one matching order => not a new customer
    return false;

  } catch (error) {
    console.error("Error checking customer:", error);
    throw error;
  }
}

// --- Helper to format dates to DD/MM/YYYY ---
const formatDate = (dateStr, createdAt) => {
  const rawDate = dateStr ? new Date(dateStr) : new Date(createdAt);
  if (!isNaN(rawDate.getTime())) {
    return rawDate.toISOString().split('T')[0].split('-').reverse().join('/');
  }
  return dateStr || '';
};

// 1. Invoices Fetcher
const getInvoicesQuery = async (dateFilter) => {
  try {
    const query = { isCanceled: { $ne: true }, unsureOrder: { $ne: true }, isShipment: false, isPayment: true, ...dateFilter };
    const orders = await Orders.find(query).populate('user').lean();
    const rows = [];
  
    for (const order of orders) {
      const invoiceDate = formatDate(order.createdAt, order.createdAt);
  
      rows.push({
        'id': order.orderId,
        'partner_id/id': order.user?.customerId || 'A000',
        'invoice_date': invoiceDate,
        'invoice_date_due': invoiceDate,
        'invoice_line_ids/product_id': 'شراء من المواقع',
        'invoice_line_ids/price_unit': order.totalInvoice || 0,
        'currency_id': 'USD',
        'currency_rate': 1,
        'invoice_line_ids/tax_ids': '0% EX',
        'invoice_line_ids/quantity': 1,
        'ref': order.orderId,
      });
    }
    return rows;

  } catch (error) {
    console.error('Error fetching invoices:', error);
    throw new ErrorHandler(500, 'Error fetching invoices');
  }
};

async function getPurchaseItemsByDate(startDate, endDate) {
try {
    let start, end;

    if (endDate) {
      start = new Date(startDate);
      start.setUTCHours(0, 0, 0, 0);

      end = new Date(endDate);
      end.setUTCHours(23, 59, 59, 999);
    } else {
      start = new Date(startDate);
      start.setUTCHours(0, 0, 0, 0);

      end = new Date(startDate);
      end.setUTCHours(23, 59, 59, 999);
    }

    const purchaseItems = await Orders.aggregate([
      // 1. Deconstruct the purchaseItems array
      { $unwind: '$purchaseItems' },

      // 2. Filter by date boundary
      {
        $match: {
          'purchaseItems.date': {
            $gte: start,
            $lte: end
          }
        }
      },

      // 3. Reshape and promote purchaseItems to the top level
      {
        $replaceRoot: {
          newRoot: {
            $mergeObjects: [
              '$purchaseItems',
              { orderId: '$orderId', orderDbId: '$_id' } // Attach parent order ref
            ]
          }
        }
      }
    ]);

    return purchaseItems;
  } catch (error) {
    console.error('Error fetching purchase items by date:', error);
    throw error;
  }
}

module.exports = {
  payFeesLYD, cancelInvoicePackages, deliveryInvoiceOf, refundWalletPayment, statementOfPayment, getPurchaseItemsByDate, getInvoicesQuery, formatDate, cleanUpInventory, isNewCustomer, createInvoice, invoiceItem, pointsUsdOf, updateOrderStatuses, useWalletBalance, processPackagesPayment, allocatePayment, payAllocations, checkSufficientFunds, truncateToTwo, getUserWalletMap, validatePayment, validatePackages, loadDeliverablePackages, redeemDeliveryPoints, claimPackagesForDelivery, calculateRate, withCalculatedRate, deliveryMoment };
