// Smart shipment import (owner 2026-12-01): create the orders of a fully reviewed batch. Each order
// is made in its own transaction through the invoice form's core (createOrderRecord), so waiting
// packages link and accounting follows as for any order; the batch records the order in the same
// transaction, so running it again never creates an order twice.
const orderid = require('order-id')('key');
const Users = require('../../models/user');
const Orders = require('../../models/order');
const ShipmentImport = require('../../models/shipmentImport');
const { runInTransaction } = require('../../accounting/services/transaction');
const { createOrderRecord } = require('../createOrderRecord');
const { findMatches, MAX_NUMBERS } = require('../trackingLinks');
const { normalizeTracking } = require('./rules');
const { UNKNOWN_CUSTOMER_ID } = require('./resolve');

// The order is dated with its Excel row (owner 2026-12-01), at noon in Libya so the day never shifts
const orderDateOf = (group) => new Date(`${group.date}T12:00:00+02:00`);

const SHIPPED_TO_LIBYA = 2; // getOrderSteps of a shipment order: prepare, arrived, shipped to Libya
const COUNTRY_LABELS = { china: 'الصين', uae: 'الإمارات', turkey: 'تركيا', usa: 'أمريكا', uk: 'بريطانيا' };

const nameOf = (user) => [user?.firstName, user?.lastName].filter(Boolean).join(' ');
const activeRowsOf = (batch, group) => group.rowIds.map((id) => batch.rows.find((r) => String(r._id) === String(id))).filter((r) => r && !r.ignored);

// Why the batch cannot be created yet; empty when it can
const blockersOf = (batch) => {
  const reasons = new Set();
  for (const group of batch.groups) {
    const rows = activeRowsOf(batch, group);
    if (!rows.length || group.orderObjectId) continue;
    if (!group.reviewed) reasons.add('طلبية لم تُراجع بعد');
    if (rows.some((r) => r.customerDecision === 'suggested')) reasons.add('عميل مقترح لم يُحسم (اختر العميل أو اتركها مجهولة)');
    if (rows.some((r) => !(r.images || []).length && !r.noImagesOk)) reasons.add('طرد بدون صور لم يُؤكَّد');
  }
  return [...reasons];
};

// The text of the tracking update, written for this batch's country
const activityText = (text, country) => String(text || '').replace(/\[بلد الشحن\]/g, COUNTRY_LABELS[country] || country || 'بلد الشراء').replace(/ {2,}/g, ' ').trim();

const packageOf = (row, group) => {
  const bySea = group.method === 'sea' || (group.method === 'unknown' && !(row.weight > 0));
  return {
    arrived: true, arrivedLibya: false, paid: false,
    deliveredPackages: {
      trackingNumber: row.tracking,
      weight: bySea ? row.cbm : row.weight,
      measureUnit: bySea ? 'CBM' : 'KG',
      exiosPrice: group.price,
      shipmentMethod: group.method === 'unknown' ? undefined : group.method,
      boxesCount: row.boxes ? String(row.boxes) : undefined,
      arrivedAt: new Date(`${row.date}T12:00:00.000Z`),
    },
  };
};

// Numbers now on a real order somewhere (typed after the upload, or another batch)
const newDuplicates = async (rows) => {
  const numbers = [...new Set(rows.flatMap((r) => [r.tracking, r.rawTracking]).filter(Boolean).map(normalizeTracking))];
  const found = [];
  for (let i = 0; i < numbers.length; i += MAX_NUMBERS) found.push(...await findMatches(numbers.slice(i, i + MAX_NUMBERS)));
  const real = new Set(found.filter((m) => !m.unsureOrder && !m.isCanceled).map((m) => m.trackingNumber));
  return rows.filter((r) => !r.forceDuplicate && (real.has(normalizeTracking(r.tracking)) || real.has(normalizeTracking(r.rawTracking))));
};

// An order number nobody has (the invoice form checks the same)
const freeOrderId = async (session) => {
  for (;;) {
    const orderId = orderid.generate().slice(7, 17);
    if (!await Orders.exists({ orderId }).session(session || null)) return orderId;
  }
};

const createGroup = async (batch, group, actor) => {
  const rows = activeRowsOf(batch, group);
  const duplicates = await newDuplicates(rows);
  if (duplicates.length) {
    throw Object.assign(new Error(`رقم تتبع مكرر أُدخل في النظام بعد رفع الملف: ${duplicates.map((r) => r.tracking).join('، ')}`), { backToReview: true });
  }
  const user = await Users.findById(group.customer).lean();
  if (!user) throw new Error('العميل غير موجود');
  const blockedRows = rows.filter((r) => r.blocked);
  const reason = [...new Set(blockedRows.map((r) => r.blockReason).filter(Boolean))].join(' | ').slice(0, 500);
  const body = {
    // As the invoice form fills them: the customer's email is their account's username
    customerId: user.customerId, fullName: nameOf(user), phone: user.phone, email: user.username,
    fromWhere: batch.settings.country, toWhere: group.city, method: group.method,
    // The order's Exios price, as on the invoice form: the price chosen for its packages (owner 2026-12-01)
    exiosShipmentPrice: group.price,
    isPayment: false, isShipment: true, placedAt: group.office, items: '[]', productName: '-',
    paymentList: JSON.stringify(rows.map((row) => packageOf(row, group))),
  };
  await runInTransaction(async (session) => {
    const order = await createOrderRecord(body, actor, {
      session, user, orderId: await freeOrderId(session),
      // The order's admin photos: its «Admin images», never shown to the customer
      images: (group.adminImages || []).map((image) => ({ ...image, category: 'invoice' })),
      extra: {
        madeBy: actor._id, orderStatus: SHIPPED_TO_LIBYA, createdAt: orderDateOf(group),
        ...(blockedRows.length && { shippingBlocked: true, shippingBlockReason: reason, shippingBlockedAt: new Date(), shippingBlockedBy: actor._id }),
      },
    });
    // The photos uploaded during review go on their packages (uploaded once, never copied)
    const images = {};
    rows.forEach((row, index) => { if ((row.images || []).length) images[`paymentList.${index}.images`] = row.images; });
    await Orders.updateOne({ _id: order._id }, {
      ...(Object.keys(images).length && { $set: images }),
      $push: { activity: { country: batch.settings.country, description: activityText(batch.settings.activityText, batch.settings.country) } },
    }, { session });
    // Recorded with the order: a second run finds it and creates nothing
    const marked = await ShipmentImport.updateOne({ _id: batch._id, groups: { $elemMatch: { key: group.key, orderObjectId: null } } }, {
      $set: {
        'groups.$.orderObjectId': order._id, 'groups.$.orderId': order.orderId, 'groups.$.error': '',
        'groups.$.steps': { created: true, imagesLinked: true, activity: true }, 'job.heartbeatAt': new Date(),
      },
      // A review save read before this order was recorded must be read again, never written over it
      $inc: { __v: 1 },
    }, { session });
    if (!marked.modifiedCount) throw new Error('أُنشئت هذه الطلبية في تشغيل آخر');
  });
};

// One message per customer (never the unknown customer), naming all their orders in the batch
const messagesOf = async (batch) => {
  const messages = (batch.messages || []).map((m) => ({ ...m }));
  for (const group of batch.groups.filter((g) => g.orderObjectId && g.customerId !== UNKNOWN_CUSTOMER_ID)) {
    let message = messages.find((m) => String(m.customer) === String(group.customer));
    if (!message) {
      const user = await Users.findById(group.customer).select('firstName lastName phone customerId').lean();
      message = { customer: group.customer, customerId: group.customerId, name: nameOf(user), phone: user?.phone ? String(user.phone) : '', orderIds: [], text: '', status: 'pending', error: '' };
      messages.push(message);
    }
    if (!message.orderIds.includes(group.orderId)) message.orderIds.push(group.orderId);
  }
  return messages;
};

const runCreateJob = async (importId, actor) => {
  await ShipmentImport.updateOne({ _id: importId }, { $set: { status: 'creating', job: { kind: 'create', running: true, paused: null, startedAt: new Date(), heartbeatAt: new Date() } }, $inc: { __v: 1 } });
  try {
    const batch = await ShipmentImport.findById(importId).lean();
    for (const group of batch.groups) {
      // Only what was reviewed: never an order the reviewer did not confirm
      if (group.orderObjectId || !group.reviewed || !activeRowsOf(batch, group).length) continue;
      try {
        await createGroup(batch, group, actor);
      } catch (error) {
        await ShipmentImport.updateOne({ _id: importId, 'groups.key': group.key }, {
          $set: { 'groups.$.error': error.message, ...(error.backToReview && { 'groups.$.reviewed': false }) }, $inc: { __v: 1 },
        });
      }
    }
    const after = await ShipmentImport.findById(importId).lean();
    const pending = after.groups.some((g) => !g.orderObjectId && activeRowsOf(after, g).length);
    await ShipmentImport.updateOne({ _id: importId }, { $set: { status: pending ? 'draft' : 'created', messages: await messagesOf(after) }, $inc: { __v: 1 } });
  } finally {
    await ShipmentImport.updateOne({ _id: importId }, { $set: { 'job.running': false } });
  }
};

module.exports = { runCreateJob, blockersOf, activityText, SHIPPED_TO_LIBYA };
