// Trips shipped by the carrier under one bill of lading (بوليصة مجمّعة, owner's request 2026-11-30).
// The trips stay separate (own number, packages, history) and are only linked here; the carrier's
// single invoice is split over them in accounting (accounting/services/tripConsolidation.js).
const mongoose = require('mongoose');
const Inventory = require('../models/inventory');
const TripConsolidation = require('../models/tripConsolidation');
const ErrorHandler = require('../utils/errorHandler');
const { runInTransaction } = require('../accounting/services/transaction');
const { emitAccountingEvent } = require('../accounting/services/events');
const { refreshTripPackages } = require('../accounting/services/tripLinks');
const service = require('../accounting/services/tripConsolidation');

const isId = (value) => mongoose.isValidObjectId(String(value || '')) && String(value).length === 24;
const fail = (message, status = 400) => new ErrorHandler(status, message);
const text = (value) => String(value ?? '').trim();
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// The Consolidation shape of the design: the link, whether a posted bill locks it, its trips
async function present(consolidation, { session } = {}) {
  const doc = consolidation.toObject ? consolidation.toObject() : consolidation;
  return {
    _id: doc._id, billOfLading: doc.billOfLading || '', containerNumber: doc.containerNumber || '', shippingType: doc.shippingType,
    arrivalDate: doc.arrivalDate || null, note: doc.note || '', tripIds: doc.tripIds,
    locked: await service.isLocked(doc._id, { session }),
    trips: await service.tripSummaries(doc.tripIds, { session }),
  };
}

// Trips that may join a link: real trips (not warehouses), all air or all sea, none in another link
async function checkTrips(tripIds, { session, shippingType, consolidationId } = {}) {
  const ids = [...new Set((tripIds || []).map(String))];
  if (ids.length !== (tripIds || []).length) throw fail('الرحلة مكررة في البوليصة المجمّعة');
  if (ids.length < 2) throw fail('البوليصة المجمّعة تحتاج رحلتين على الأقل');
  if (!ids.every(isId)) throw fail('رحلة غير صالحة');
  const trips = await Inventory.find({ _id: { $in: ids } }).select('voyage inventoryType shippingType consolidationId').session(session).lean();
  if (trips.length !== ids.length) throw fail('رحلة غير موجودة', 404);
  if (trips.some((trip) => trip.inventoryType !== 'inventoryGoods')) throw fail('تُربط رحلات الشحن فقط، لا المخازن');
  const types = new Set(trips.map((trip) => trip.shippingType));
  if (types.has('domestic')) throw fail('الشحن الداخلي لا يُربط ببوليصة مجمّعة');
  if (types.size !== 1 || (shippingType && !types.has(shippingType))) throw fail('رحلات البوليصة المجمّعة من نوع شحن واحد (جوي أو بحري)');
  const taken = trips.find((trip) => trip.consolidationId && String(trip.consolidationId) !== String(consolidationId || ''));
  if (taken) throw fail(`الرحلة ${taken.voyage} مربوطة ببوليصة مجمّعة أخرى`);
  return { ids, trips, shippingType: [...types][0] };
}

// The bill of lading / container given on the link are written on its trips too (container: sea)
const documentFields = (body, shippingType) => {
  const set = {};
  if (body.billOfLading !== undefined) set.billOfLading = text(body.billOfLading);
  if (body.containerNumber !== undefined && shippingType === 'sea') set.containerNumber = text(body.containerNumber);
  return set;
};

const run = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (error) {
    return next(new ErrorHandler(error.statusCode || 500, error.message));
  }
};

module.exports.list = run(async (req, res) => {
  const { tripId } = req.query;
  if (!isId(tripId)) return res.status(200).json({ results: [] });
  const found = await TripConsolidation.findOne({ tripIds: tripId });
  res.status(200).json({ results: found ? [await present(found)] : [] });
});

// Other unlinked trips of the same type carrying the same (non-empty) bill of lading
module.exports.suggest = run(async (req, res) => {
  const { tripId } = req.query;
  if (!isId(tripId)) throw fail('رحلة غير صالحة');
  const trip = await Inventory.findById(tripId).select('shippingType billOfLading').lean();
  if (!trip) throw fail('رحلة غير موجودة', 404);
  const bol = text(trip.billOfLading);
  if (!bol || !['air', 'sea'].includes(trip.shippingType)) return res.status(200).json({ results: [] });
  const others = await Inventory.find({
    _id: { $ne: trip._id }, inventoryType: 'inventoryGoods', shippingType: trip.shippingType, consolidationId: null,
    billOfLading: new RegExp(`^\\s*${bol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i'),
  }).select('_id').sort({ createdAt: 1 }).limit(50).lean();
  res.status(200).json({ results: await service.tripSummaries(others.map((t) => t._id)) });
});

module.exports.get = run(async (req, res) => {
  res.status(200).json(await present(await service.loadConsolidation(req.params.id)));
});

module.exports.create = run(async (req, res) => {
  const body = req.body || {};
  const created = await runInTransaction(async (session) => {
    const { ids, trips, shippingType } = await checkTrips(body.tripIds, { session });
    const set = documentFields(body, shippingType);
    const [consolidation] = await TripConsolidation.create([{
      tripIds: ids, shippingType, note: body.note ? text(body.note) : undefined, createdBy: req.user?._id,
      billOfLading: set.billOfLading ?? (await Inventory.findOne({ _id: { $in: ids }, billOfLading: { $nin: [null, ''] } }).select('billOfLading').session(session).lean())?.billOfLading,
      containerNumber: set.containerNumber,
    }], { session });
    // Only trips still free are taken; a concurrent link of one of them fails here
    const linked = await Inventory.updateMany({ _id: { $in: ids }, consolidationId: null }, { $set: { consolidationId: consolidation._id, ...set } }, { session });
    if (linked.modifiedCount !== trips.length) throw fail('إحدى الرحلات رُبطت ببوليصة أخرى للتو؛ أعد المحاولة');
    return consolidation;
  });
  res.status(200).json(await present(created));
});

module.exports.update = run(async (req, res) => {
  const body = req.body || {};
  const updated = await runInTransaction(async (session) => {
    const consolidation = await service.loadConsolidation(req.params.id, { session });
    const current = consolidation.tripIds.map(String);
    let ids = current;
    if (body.tripIds !== undefined) {
      ({ ids } = await checkTrips(body.tripIds, { session, shippingType: consolidation.shippingType, consolidationId: consolidation._id }));
      const removed = current.filter((id) => !ids.includes(id));
      // A posted bill split its invoice over these trips
      if (removed.length && await service.isLocked(consolidation._id, { session })) {
        throw fail('فاتورة مرحّلة وُزِّعت على رحلات هذه البوليصة؛ لا تُزال منها رحلة. ألغِ الفاتورة أولاً');
      }
      if (removed.length) await Inventory.updateMany({ _id: { $in: removed }, consolidationId: consolidation._id }, { $set: { consolidationId: null } }, { session });
      const added = ids.filter((id) => !current.includes(id));
      if (added.length) {
        const linked = await Inventory.updateMany({ _id: { $in: added }, consolidationId: null }, { $set: { consolidationId: consolidation._id } }, { session });
        if (linked.modifiedCount !== added.length) throw fail('إحدى الرحلات رُبطت ببوليصة أخرى للتو؛ أعد المحاولة');
      }
      consolidation.tripIds = ids;
    }
    const set = documentFields(body, consolidation.shippingType);
    Object.assign(consolidation, set);
    if (body.note !== undefined) consolidation.note = text(body.note);
    await consolidation.save({ session });
    if (Object.keys(set).length) await Inventory.updateMany({ _id: { $in: ids } }, { $set: set }, { session });
    return consolidation;
  });
  res.status(200).json(await present(updated));
});

module.exports.remove = run(async (req, res) => {
  await runInTransaction(async (session) => {
    const consolidation = await service.loadConsolidation(req.params.id, { session });
    if (await service.isLocked(consolidation._id, { session })) {
      throw fail('فاتورة مرحّلة وُزِّعت على رحلات هذه البوليصة؛ لا تُفصل. ألغِ الفاتورة أولاً');
    }
    await Inventory.updateMany({ consolidationId: consolidation._id }, { $set: { consolidationId: null } }, { session });
    await TripConsolidation.deleteOne({ _id: consolidation._id }, { session });
  });
  res.status(200).json({ success: true });
});

// The shipment arrived in Libya: the date goes on the link and on each trip, as the trip edit does
module.exports.arrival = run(async (req, res) => {
  const day = text(req.body?.arrivalDate);
  if (!DAY.test(day) || Number.isNaN(new Date(day).getTime())) throw fail('تاريخ الوصول غير صالح');
  const updated = await runInTransaction(async (session) => {
    const consolidation = await service.loadConsolidation(req.params.id, { session });
    consolidation.arrivalDate = new Date(day);
    await consolidation.save({ session });
    for (const tripId of consolidation.tripIds) {
      await Inventory.updateOne({ _id: tripId }, { $set: { arrivalDate: new Date(day) } }, { session });
      await refreshTripPackages(tripId, { session });
      await emitAccountingEvent('trip', tripId, {}, req.user, { session });
    }
    return consolidation;
  });
  res.status(200).json(await present(updated));
});
