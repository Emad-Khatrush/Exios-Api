// Trips shipped under one bill of lading (بوليصة مجمّعة, owner's request 2026-11-30): the weights,
// the split of the carrier's single invoice over the trips, the snapshot kept on that bill and the
// redistribute entry when the trips' weights change after it was posted. The split uses the same
// basis as a trip's own cost sharing (claims/sync.js tripAllocation): the chargeable weight of the
// non-cancelled packages whose paymentList.tripId is the trip.
const mongoose = require('mongoose');
const { JournalEntry } = require('../models');
const { SupplierBill } = require('../models/documents');
const Order = require('../../models/order');
const Inventory = require('../../models/inventory');
const TripConsolidation = require('../../models/tripConsolidation');
const ErrorHandler = require('../../utils/errorHandler');
const { postEntry } = require('./ledger');
const { resolveAccount } = require('./roles');
const { nextSeq } = require('./counter');
const { today } = require('./dates');
const { logAudit } = require('./audit');

const fail = (message, status = 400) => new ErrorHandler(status, message);
const oid = (value) => new mongoose.Types.ObjectId(String(value));
const isId = (value) => mongoose.isValidObjectId(String(value || '')) && String(value).length === 24;
const unique = (ids) => [...new Set((ids || []).map(String))];
// Weights compared and split in thousandths, as tripAllocation does per package
const milli = (weight) => Math.round(Number(weight || 0) * 1000);
const EVENT = 'CONSOLIDATION_REDISTRIBUTE';
// A trip's share may drift this much (in ratio) before the exceptions report flags the bill
const DRIFT = 0.005;

// tripId -> { weight, packageCount } for these trips (0 for a trip with no package)
async function tripWeights(tripIds, { session } = {}) {
  const ids = unique(tripIds).filter(isId);
  const out = new Map(ids.map((id) => [id, { weight: 0, packageCount: 0 }]));
  if (!ids.length) return out;
  const objectIds = ids.map(oid);
  const rows = await Order.aggregate([
    { $match: { 'paymentList.tripId': { $in: objectIds }, isCanceled: { $ne: true } } },
    { $unwind: '$paymentList' },
    { $match: { 'paymentList.tripId': { $in: objectIds } } },
    { $group: {
      _id: '$paymentList.tripId',
      weight: { $sum: { $convert: { input: '$paymentList.deliveredPackages.weight.total', to: 'double', onError: 0, onNull: 0 } } },
      packageCount: { $sum: 1 },
    } },
  ]).session(session || null);
  rows.forEach((row) => out.set(String(row._id), { weight: milli(row.weight) / 1000, packageCount: row.packageCount }));
  return out;
}

// The trips of a consolidation as the screens show them (TripSummary of the design)
async function tripSummaries(tripIds, { session } = {}) {
  const ids = unique(tripIds).filter(isId);
  const trips = await Inventory.find({ _id: { $in: ids } })
    .select('voyage shippingType status arrivalDate billOfLading containerNumber').session(session || null).lean();
  const byId = new Map(trips.map((trip) => [String(trip._id), trip]));
  const weights = await tripWeights(ids, { session });
  return ids.filter((id) => byId.has(id)).map((id) => {
    const trip = byId.get(id);
    return {
      _id: trip._id, voyage: trip.voyage, shippingType: trip.shippingType, status: trip.status, arrivalDate: trip.arrivalDate || null,
      billOfLading: trip.billOfLading || '', containerNumber: trip.containerNumber || '', ...weights.get(id),
    };
  });
}

// Locked while a posted (not cancelled) bill split its invoice over it
const isLocked = async (consolidationId, { session } = {}) => !!(await SupplierBill.exists({
  'consolidation.consolidationId': oid(consolidationId), status: 'posted',
}).session(session || null));

// Splits `amount` (bill currency) by weight: 2 decimals, the rounding remainder on the last trip.
// No weight at all: every amount 0 and every trip missing, the accountant types the split.
function splitAmounts(amount, weights) {
  const cents = Math.round(Number(amount || 0) * 100);
  const units = weights.map(milli);
  const total = units.reduce((sum, w) => sum + w, 0);
  if (!total) return weights.map(() => ({ ratio: 0, amount: 0 }));
  let given = 0;
  return units.map((w, index) => {
    const share = index === units.length - 1 ? cents - given : Math.round((cents * w) / total);
    given += share;
    return { ratio: w / total, amount: share / 100 };
  });
}

async function loadConsolidation(id, { session } = {}) {
  if (!isId(id)) throw fail('البوليصة المجمّعة غير موجودة', 404);
  const consolidation = await TripConsolidation.findById(id).session(session || null);
  if (!consolidation) throw fail('البوليصة المجمّعة غير موجودة', 404);
  return consolidation;
}

// `only`: the trips this cost concerns (owner 2026-12-02: sometimes two of the linked trips), all
// when empty; a trip not in the consolidation is refused
async function split(id, amount, only) {
  const consolidation = await loadConsolidation(id);
  if (amount !== undefined && amount !== '' && !Number.isFinite(Number(amount))) throw fail('المبلغ غير صالح');
  const chosen = unique(only).filter(Boolean);
  const members = new Set(consolidation.tripIds.map(String));
  if (chosen.some((tripId) => !members.has(tripId))) throw fail('رحلة ليست من رحلات البوليصة المجمّعة');
  const trips = await tripSummaries(chosen.length ? consolidation.tripIds.filter((tripId) => chosen.includes(String(tripId))) : consolidation.tripIds);
  const parts = splitAmounts(amount, trips.map((trip) => trip.weight));
  const noWeight = parts.every((part) => !part.ratio);
  return {
    consolidationId: consolidation._id,
    billOfLading: consolidation.billOfLading || '',
    trips: trips.map((trip, index) => ({ tripId: trip._id, voyage: trip.voyage, weight: trip.weight, ...parts[index] })),
    missingWeight: trips.filter((trip) => noWeight || !(trip.weight > 0)).map((trip) => trip._id),
  };
}

// Bill input check (create, draft edit, post): each line carrying consolidationId is a trip line
// whose trip belongs to that consolidation; one consolidation per bill
async function validateBillConsolidation(input, { session } = {}) {
  const lineIds = unique((input.lines || []).map((line) => line.consolidationId).filter(Boolean));
  const headId = input.consolidation?.consolidationId ? String(input.consolidation.consolidationId) : null;
  if (!lineIds.length) return null;
  if (lineIds.length > 1 || (headId && headId !== lineIds[0])) throw fail('الفاتورة توزَّع على بوليصة مجمّعة واحدة فقط');
  if (!isId(lineIds[0])) throw fail('البوليصة المجمّعة غير موجودة');
  const consolidation = await TripConsolidation.findById(lineIds[0]).select('tripIds billOfLading').session(session || null).lean();
  if (!consolidation) throw fail('البوليصة المجمّعة غير موجودة');
  const members = new Set(consolidation.tripIds.map(String));
  for (const [index, line] of (input.lines || []).entries()) {
    if (!line.consolidationId) continue;
    if (line.target !== 'trip' || !members.has(String(line.tripId || ''))) {
      throw fail(`السطر ${index + 1}: الرحلة ليست من رحلات البوليصة المجمّعة ${consolidation.billOfLading || ''}`.trim());
    }
  }
  return consolidation;
}

// The trips a bill's split concerns: the consolidation's trips and any trip its split lines hold
const billTrips = (bill, consolidation) => unique([
  ...(consolidation?.tripIds || []),
  ...bill.lines.filter((line) => line.consolidationId).map((line) => line.tripId),
]);

// Saved on the bill when it is posted (never trusted from the client) and after a redistribute
async function snapshot(bill, { session } = {}) {
  const line = bill.lines.find((l) => l.consolidationId);
  if (!line) {
    if (bill.consolidation?.consolidationId) bill.consolidation = undefined;
    return;
  }
  const consolidation = await TripConsolidation.findById(line.consolidationId).select('tripIds').session(session || null).lean();
  const ids = billTrips(bill, consolidation);
  const weights = await tripWeights(ids, { session });
  bill.consolidation = { consolidationId: line.consolidationId, weights: ids.map((tripId) => ({ tripId, weight: weights.get(tripId).weight })), at: new Date() };
}

// Moves trip cost WIP between the trips so each holds (the bill's split USD) x (its weight ratio
// now). The carrier's payable is untouched. Posted today (the ledger moves it past a locked period).
async function redistribute(id, { billId } = {}, { session, req } = {}) {
  const consolidation = await loadConsolidation(id, { session });
  if (!isId(billId)) throw fail('اختر الفاتورة');
  const bill = await SupplierBill.findById(billId).session(session);
  if (!bill || bill.status !== 'posted') throw fail('الفاتورة غير موجودة أو غير مُرحَّلة');
  if (String(bill.consolidation?.consolidationId || '') !== String(consolidation._id)) throw fail('هذه الفاتورة لم تُوزَّع على هذه البوليصة المجمّعة');
  // Written first: two redistributes of one bill conflict here instead of both posting
  await SupplierBill.updateOne({ _id: bill._id }, { $inc: { allocationVersion: 1 } }, { session });

  const ids = billTrips(bill, consolidation);
  const wip = await resolveAccount('trip_cost_wip');
  const held = new Map(ids.map((tripId) => [tripId, 0]));
  let totalUsd = 0;
  bill.lines.filter((line) => line.consolidationId).forEach((line) => {
    held.set(String(line.tripId), (held.get(String(line.tripId)) || 0) + (line.usd || 0));
    totalUsd += line.usd || 0;
  });
  // Earlier corrections of this bill (and any reversal of one)
  const earlier = await JournalEntry.find({ eventType: EVENT, 'source.id': bill._id }).select('_id').session(session).lean();
  const corrections = await JournalEntry.find({ $or: [{ _id: { $in: earlier.map((e) => e._id) } }, { reversalOf: { $in: earlier.map((e) => e._id) } }] })
    .select('lines.accountId lines.tripId lines.debit lines.credit').session(session).lean();
  corrections.forEach((entry) => entry.lines.forEach((line) => {
    if (String(line.accountId) !== String(wip._id) || !line.tripId || !held.has(String(line.tripId))) return;
    held.set(String(line.tripId), held.get(String(line.tripId)) + (line.debit || 0) - (line.credit || 0));
  }));

  const weights = await tripWeights(ids, { session });
  const weightRows = ids.map((tripId) => ({ tripId, weight: weights.get(tripId).weight }));
  const { allocate } = require('./claims/sync');
  const units = weightRows.map((row) => milli(row.weight));
  const want = units.some(Boolean) ? allocate(totalUsd, units) : ids.map((tripId) => held.get(tripId));
  const moved = ids.map((tripId, index) => ({ tripId: oid(tripId), usd: want[index] - held.get(tripId) })).filter((row) => row.usd);

  if (moved.length) {
    if (moved.reduce((sum, row) => sum + row.usd, 0) !== 0) throw fail('تعذّر التوزيع: ما على الرحلات لا يساوي مبلغ الفاتورة الموزَّع');
    const trips = new Map((await Inventory.find({ _id: { $in: moved.map((row) => row.tripId) } }).select('voyage inventoryPlace').session(session).lean())
      .map((trip) => [String(trip._id), trip]));
    const seq = await nextSeq(`EV:${EVENT}:${bill._id}`, session);
    await postEntry({
      eventType: EVENT,
      eventKey: `${EVENT}:${bill._id}:${seq}`,
      date: today(),
      description: `إعادة توزيع فاتورة ${bill.number} على رحلات البوليصة ${consolidation.billOfLading || ''} بعد تغيّر الأوزان`.replace(/\s+/g, ' ').trim(),
      source: { model: 'AccountingSupplierBill', id: bill._id },
      lines: moved.map((row) => ({
        accountId: wip._id, tripId: row.tripId, office: trips.get(String(row.tripId))?.inventoryPlace,
        debit: row.usd > 0 ? row.usd : 0, credit: row.usd < 0 ? -row.usd : 0,
        label: `تكلفة الرحلة ${trips.get(String(row.tripId))?.voyage || ''} من البوليصة المجمّعة`.trim(),
      })),
    }, { session, user: req?.user });
    // Each touched trip shares its new cost over its packages again
    const { syncTrip } = require('./claims/sync');
    for (const row of moved) await syncTrip(row.tripId, { session, user: req?.user });
  }

  const before = bill.consolidation ? JSON.parse(JSON.stringify(bill.consolidation)) : null;
  await SupplierBill.updateOne({ _id: bill._id }, { $set: { 'consolidation.weights': weightRows.map((row) => ({ tripId: oid(row.tripId), weight: row.weight })), 'consolidation.at': new Date() } }, { session });
  await logAudit({ req, action: 'bill.consolidationRedistribute', model: 'AccountingSupplierBill', docId: bill._id,
    before: { consolidation: before }, after: { consolidation: { consolidationId: consolidation._id, weights: weightRows }, moved } }, session);
  return { moved, weights: weightRows };
}

// Exceptions report: posted split bills whose trips' weight shares moved more than half a point
async function weightDrift() {
  const bills = await SupplierBill.find({ status: 'posted', 'consolidation.consolidationId': { $ne: null } })
    .select('number consolidation lines.tripId lines.consolidationId').lean();
  if (!bills.length) return [];
  const consolidations = new Map((await TripConsolidation.find({ _id: { $in: bills.map((b) => b.consolidation.consolidationId) } })
    .select('tripIds billOfLading').lean()).map((c) => [String(c._id), c]));
  const tripsOf = new Map(bills.map((bill) => [String(bill._id), unique([
    ...billTrips(bill, consolidations.get(String(bill.consolidation.consolidationId))),
    ...(bill.consolidation.weights || []).map((w) => w.tripId),
  ])]));
  const allTrips = unique([...tripsOf.values()].flat());
  const current = await tripWeights(allTrips);
  const voyages = new Map((await Inventory.find({ _id: { $in: allTrips } }).select('voyage').lean()).map((t) => [String(t._id), t.voyage]));
  const ratios = (map, ids) => {
    const total = ids.reduce((sum, id) => sum + milli(map.get(id)), 0);
    return new Map(ids.map((id) => [id, total ? milli(map.get(id)) / total : 0]));
  };
  const items = [];
  bills.forEach((bill) => {
    const ids = tripsOf.get(String(bill._id));
    const stored = new Map((bill.consolidation.weights || []).map((w) => [String(w.tripId), w.weight]));
    const now = new Map(ids.map((id) => [id, current.get(id)?.weight || 0]));
    const was = ratios(stored, ids);
    const is = ratios(now, ids);
    if (!ids.some((id) => Math.abs(was.get(id) - is.get(id)) > DRIFT)) return;
    const consolidation = consolidations.get(String(bill.consolidation.consolidationId));
    const name = consolidation?.billOfLading || ids.map((id) => voyages.get(id)).filter(Boolean).join(' + ');
    items.push({
      label: `بوليصة ${name} · فاتورة ${bill.number}`, url: `/accounting/bills/${bill._id}`,
      consolidationId: String(bill.consolidation.consolidationId), billId: String(bill._id), note: 'الأوزان تغيّرت بعد التوزيع',
    });
  });
  return items;
}

module.exports = {
  tripWeights, tripSummaries, isLocked, splitAmounts, split, validateBillConsolidation, snapshot, redistribute, weightDrift, loadConsolidation, EVENT,
};
