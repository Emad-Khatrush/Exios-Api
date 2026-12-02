// The core of creating an order, shared by the invoice form (controllers/orders.createOrder) and the
// smart shipment import (owner 2026-12-01): packages, the order, its activity, the accounting event,
// office amounts and the link with the customer's waiting packages. Runs inside the caller's
// transaction. `extra` is set on the new order last (the import's status, shipping block, date).
const Orders = require('../models/order');
const Activities = require('../models/activities');
const Offices = require('../models/office');
const ErrorHandler = require('./errorHandler');
const { assertOpenPeriod } = require('../accounting/services/periodGuard');
const { emitAccountingEvent } = require('../accounting/services/events');
const { normalizePackages } = require('./packageMeasures');

const calculateTotalInvoice = (items) => items.reduce((total, item) => total + item.unitPrice * item.quantity, 0);

const createOrderRecord = async (body, actor, { session, user, orderId, images = [], extra = {} }) => {
  const { fullName, email, phone, fromWhere, toWhere, method, exiosShipmentPrice, originShipmentPrice, weight, packageCount, netIncome, currency, creditCurrency, debt, credit } = body;
  await assertOpenPeriod(actor, extra.createdAt || body.createdAt || new Date(), { session });
  const items = JSON.parse(body.items);
  const totalInvoice = calculateTotalInvoice(items);

  // Money received is recorded as a payment on the order (Payments tab) or a wallet deposit, so it
  // reaches the books; the old "received" amounts on the order itself are no longer accepted
  const parsedPackages = JSON.parse(body.paymentList);
  const receivedOnOrder = ['receivedUSD', 'receivedLYD', 'receivedShipmentUSD', 'receivedShipmentLYD'].some((field) => Number(body[field]) > 0)
    || parsedPackages.some((data) => Number(data?.deliveredPackages?.receivedShipmentUSD) > 0 || Number(data?.deliveredPackages?.receivedShipmentLYD) > 0);
  if (receivedOnOrder) {
    throw new ErrorHandler(400, 'Amounts received can no longer be typed on the order. Record them as a payment on the order or a wallet deposit.');
  }

  const paymentList = parsedPackages.map(data => ({
    link: data.paymentLink,
    status: {
      arrived: data.arrived,
      arrivedLibya: data.arrivedLibya,
      paid: data.paid,
      // Handed to the customer only by delivering it with its payment (keepDeliveryState)
      received: false
    },
    deliveredPackages: {
      weight: {
        total: data.deliveredPackages?.weight,
        measureUnit: data.deliveredPackages?.measureUnit,
        ...(data.deliveredPackages?.actualWeight !== undefined && data.deliveredPackages?.actualWeight !== '' && { actual: Number(data.deliveredPackages.actualWeight) }),
      },
      ...(data.deliveredPackages?.volumetric && { volumetric: data.deliveredPackages.volumetric }),
      ...(Number(data.deliveredPackages?.domesticFee?.amount) > 0 && { domesticFee: data.deliveredPackages.domesticFee }),
      ...(Number(data.deliveredPackages?.customsFee?.amount) > 0 && { customsFee: data.deliveredPackages.customsFee }),
      trackingNumber: data.deliveredPackages?.trackingNumber,
      originPrice: data.deliveredPackages.originPrice,
      exiosPrice: data.deliveredPackages.exiosPrice,
      receivedShipmentUSD: data.deliveredPackages.receivedShipmentUSD,
      receivedShipmentLYD: data.deliveredPackages.receivedShipmentLYD,
      containerInfo: {
        billOfLading: data.deliveredPackages?.containerInfo?.billOfLading
      },
      // An empty method is not one of the allowed values; leave it unset instead
      shipmentMethod: data.deliveredPackages.shipmentMethod || undefined,
      receiptNo: data.deliveredPackages.receiptNo,
      boxesCount: data.deliveredPackages.boxesCount,
      locationPlace: data.deliveredPackages.locationPlace,
      ...(data.deliveredPackages.arrivedAt && { arrivedAt: data.deliveredPackages.arrivedAt }),
    },
    note: data.note,
  }))
  // Charged by volume: the chargeable weight; a transport fee in dinars gets its dollars
  await normalizePackages(paymentList);

  const [order] = await Orders.create([{
    ...body,
    user,
    orderId,
    totalInvoice,
    customerInfo: {
      fullName,
      email,
      phone
    },
    shipment: {
      fromWhere,
      toWhere,
      method,
      exiosShipmentPrice,
      originShipmentPrice,
      weight,
      packageCount
    },
    netIncome: [{
      nameOfIncome: 'payment',
      total: netIncome
    }],
    debt: {
      currency,
      total: debt
    },
    credit: {
      currency: creditCurrency,
      total: credit
    },
    activity: [{
      country: body.placedAt === 'tripoli' ? 'مكتب طرابلس' : 'مكتب بنغازي',
      description: 'في مرحلة تجهيز الطلبية'
    }],
    images,
    paymentList,
    items,
    ...extra,
  }], { session });

  await Activities.create([{
    user: actor,
    details: {
      path: '/invoices',
      status: 'added',
      type: 'order',
      actionId: order._id
    }
  }], { session })
  await emitAccountingEvent('order', order._id, {}, actor, { session });

  let totalIncreaseOfDollar = (order.receivedShipmentUSD + order.receivedUSD) || 0;
  let totalIncreaseOfDinnar = (order.receivedShipmentLYD + order.receivedLYD) || 0;

  // calculate received shipment for each package
  for (let i = 0; i < order.paymentList?.length; i++) {
    totalIncreaseOfDollar += (order.paymentList[i]?.deliveredPackages?.receivedShipmentUSD || 0);
    totalIncreaseOfDinnar += (order.paymentList[i]?.deliveredPackages?.receivedShipmentLYD || 0);
  }

  const updateQuery = {};

  if (totalIncreaseOfDollar !== 0) {
    updateQuery['usaDollar.value'] = totalIncreaseOfDollar;
  }

  if (totalIncreaseOfDinnar !== 0) {
    updateQuery['libyanDinar.value'] = totalIncreaseOfDinnar;
  }

  if (totalIncreaseOfDollar || totalIncreaseOfDinnar) {
    await Offices.findOneAndUpdate({ office: order.placedAt }, {
      $inc: updateQuery
    }, { ...({
      new: true
    }), session });
  }

  // The customer's waiting packages (طرود منتظرة) with the same tracking numbers join this order
  await require('../utils/trackingLinks').linkWaitingPackages(order, { user: actor, session });

  return order;
};

module.exports = { createOrderRecord, calculateTotalInvoice };
