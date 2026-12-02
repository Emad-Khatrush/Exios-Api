// Smart shipment import (owner 2026-12-01): match the warehouse rows to customers and to packages
// already in the system, then group them into one order per customer, day and method.
const crypto = require('crypto');
const Users = require('../../models/user');
const Orders = require('../../models/order');
const ShipmentPrice = require('../../models/shipmentPrices');
const ImportMapping = require('../../models/importMapping');
const { findMatches, MAX_NUMBERS } = require('../trackingLinks');
const rules = require('./rules');
const { priceOptions } = require('./prices');

const UNKNOWN_CUSTOMER_ID = 'A000';
const DEFAULT_PREFIXES = [{ prefix: 'WLZ-', customerId: 'N999' }, { prefix: 'WLT-', customerId: 'N999' }];
const USER_FIELDS = 'customerId firstName lastName city phone specialPrices';

const escape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nameOf = (user) => [user?.firstName, user?.lastName].filter(Boolean).join(' ');

const loadMappings = async (session) => {
  const all = await ImportMapping.find().session(session || null).lean();
  const prefixes = all.filter((m) => m.kind === 'prefix').map((m) => ({ prefix: m.from, customerId: m.customerId }));
  const codes = new Map(all.filter((m) => m.kind === 'code').map((m) => [m.from, m.customerId]));
  return { prefixes: prefixes.length ? prefixes : DEFAULT_PREFIXES, codes };
};

const userByCode = async (customerId, session) => (customerId
  ? Users.findOne({ customerId: new RegExp(`^${escape(customerId)}$`, 'i') }).select(USER_FIELDS).session(session || null).lean()
  : null);

// The closest customer codes to one the system does not know (two letters apart at most)
const suggestionsFor = async (base, session) => {
  if (!base) return [];
  const candidates = await Users.find({ customerId: new RegExp(`^${escape(base[0])}`, 'i') })
    .select('customerId firstName lastName city').limit(5000).session(session || null).lean();
  return candidates
    .map((user) => ({ user, distance: rules.editDistance(String(user.customerId).toUpperCase(), base) }))
    .filter(({ distance }) => distance <= 2)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map(({ user }) => ({ customerId: user.customerId, name: nameOf(user), city: rules.cityOfAccount(user.city) || '' }));
};

// Every match of these numbers, by normalized number
const matchesOf = async (numbers, session) => {
  const unique = [...new Set(numbers.filter(Boolean).map(rules.normalizeTracking))];
  const byNumber = new Map();
  for (let i = 0; i < unique.length; i += MAX_NUMBERS) {
    const found = await findMatches(unique.slice(i, i + MAX_NUMBERS), { session });
    found.filter((m) => !m.isCanceled).forEach((m) => byNumber.set(m.trackingNumber, [...(byNumber.get(m.trackingNumber) || []), m]));
  }
  return byNumber;
};

// The next free «day.CODE.n» number: neither in the system nor already given in this batch
const nextGeneratedNumber = async (day, base, taken, session) => {
  const prefix = `${day}.${base}.`;
  const used = await Orders.find({ 'paymentList.deliveredPackages.trackingNumber': new RegExp(`^${escape(prefix)}\\d+`, 'i') })
    .select('paymentList.deliveredPackages.trackingNumber').session(session || null).lean();
  const numbers = new Set(taken);
  used.forEach((order) => (order.paymentList || []).forEach((p) => numbers.add(rules.normalizeTracking(p.deliveredPackages?.trackingNumber))));
  let n = 1;
  while (numbers.has(rules.normalizeTracking(rules.generatedTracking(day, base, n)))) n += 1;
  return rules.generatedTracking(day, base, n);
};

const generatedPattern = (base) => new RegExp(`^\\d{4}-\\d{2}-\\d{2}\\.${escape(base)}\\.\\d+`, 'i');

const usedElsewhere = async (tracking, session) => !!await Orders.exists({ 'paymentList.deliveredPackages.trackingNumber': new RegExp(`^${escape(tracking)}$`, 'i') }).session(session || null);

// Fills each row's method, block, customer, tracking number and match. Rows are plain objects or
// subdocuments; returns plain objects. Staff choices (customerLocked, trackingEdited,
// manualIgnored, forceDuplicate, blockEdited) are kept.
const resolveRows = async (inputRows, { today, session } = {}) => {
  const { prefixes, codes } = await loadMappings(session);
  const unknownUser = await userByCode(UNKNOWN_CUSTOMER_ID, session);
  const cache = new Map();
  const findUser = async (code) => {
    if (!cache.has(code)) cache.set(code, await userByCode(code, session));
    return cache.get(code);
  };
  const suggestionCache = new Map();
  const suggest = async (base) => {
    if (!suggestionCache.has(base)) suggestionCache.set(base, await suggestionsFor(base, session));
    return suggestionCache.get(base);
  };
  const rows = inputRows.map((row) => (typeof row?.toObject === 'function' ? row.toObject() : { ...row }));

  for (const row of rows) {
    row.method = rules.methodOf(row.rawMethod);
    const block = rules.blockOf({ method: row.rawMethod, remark2: row.remark2 });
    if (!row.blockEdited) Object.assign(row, { blocked: block.blocked, blockReason: block.reason });
    row.code = rules.parseCode(row.rawCode, prefixes);
    row.suggestions = [];
    if (row.customerLocked) continue;
    const mapped = codes.get(String(row.code.raw || '').replace(/[()（）\s]/g, '').toUpperCase());
    // A real customer with the code always wins over a code remembered from an earlier batch
    const user = (!row.code.unknown ? await findUser(row.code.base) : null) || (mapped ? await findUser(mapped) : null);
    if (user) {
      Object.assign(row, { customer: user._id, customerDecision: 'auto' });
    } else if (!row.code.unknown) {
      Object.assign(row, { customer: unknownUser?._id || null, customerDecision: 'suggested', suggestions: await suggest(row.code.base) });
    } else {
      Object.assign(row, { customer: unknownUser?._id || null, customerDecision: 'unknown' });
    }
  }

  // Tracking numbers as they will be saved: the partner's code added, or a generated one
  const customerIds = [...new Set(rows.map((row) => String(row.customer)).filter((id) => id && id !== 'null'))];
  const customerCode = new Map((await Users.find({ _id: { $in: customerIds } }).select('customerId').session(session || null).lean())
    .map((user) => [String(user._id), String(user.customerId || UNKNOWN_CUSTOMER_ID).toUpperCase()]));
  const taken = new Set();
  for (const row of rows) {
    if (row.trackingEdited && row.tracking) { taken.add(rules.normalizeTracking(row.tracking)); continue; }
    const raw = String(row.rawTracking ?? '').replace(/\s+/g, '');
    const partner = row.code.partner ? `-${row.code.partner.code}` : '';
    if (rules.isUsableTracking(raw)) row.tracking = `${raw}${partner}`;
    else {
      // The warehouse's own code when it gave one (even one the system does not know), else the customer's
      const base = row.code.base || customerCode.get(String(row.customer)) || UNKNOWN_CUSTOMER_ID;
      // Kept while nobody else has taken it (another batch may have created an order with it since)
      const kept = row.tracking && generatedPattern(base).test(row.tracking) && !taken.has(rules.normalizeTracking(row.tracking))
        && !await usedElsewhere(row.tracking, session);
      if (!kept) row.tracking = `${await nextGeneratedNumber(today, base, taken, session)}${partner}`;
    }
    taken.add(rules.normalizeTracking(row.tracking));
  }

  // Where else each number is: a real order (duplicate) or a customer's waiting packages
  const rawNumbers = rows.map((row) => String(row.rawTracking ?? '').replace(/\s+/g, '')).filter(rules.isUsableTracking);
  const matches = await matchesOf([...rows.map((row) => row.tracking), ...rawNumbers], session);
  const seen = new Set();
  for (const row of rows) {
    const own = [rules.normalizeTracking(row.tracking), rules.normalizeTracking(row.rawTracking)];
    const found = [...new Set(own)].flatMap((n) => matches.get(n) || []);
    const real = found.find((m) => !m.unsureOrder);
    const waiting = found.find((m) => m.unsureOrder);
    row.matchOrder = null;
    if (seen.has(own[0])) row.match = 'in-file-duplicate';
    else if (real) Object.assign(row, { match: 'duplicate', matchOrder: { orderObjectId: real.orderObjectId, orderId: real.orderId, customerId: real.customer?.customerId || '' } });
    else if (waiting) {
      const owner = waiting.customer;
      const ownerId = owner?._id ? String(owner._id) : '';
      // An unknown code whose number a customer reported: that customer is the suggestion
      if (!row.customerLocked && row.customerDecision === 'unknown' && ownerId) {
        Object.assign(row, { customer: owner._id, customerDecision: 'suggested', suggestions: [{ customerId: owner.customerId, name: owner.name, city: '' }] });
      }
      row.match = String(row.customer) === ownerId ? 'waiting-same' : 'waiting-other';
      row.matchOrder = { orderObjectId: waiting.orderObjectId, orderId: waiting.orderId, customerId: owner?.customerId || '' };
    } else row.match = 'new';
    seen.add(own[0]);
    const autoIgnored = (row.match === 'duplicate' || row.match === 'in-file-duplicate') && !row.forceDuplicate;
    row.ignored = !!row.manualIgnored || autoIgnored;
  }
  return rows;
};


// What review covers: any change here after «reviewed» means the order is reviewed again.
// Photos are left out on purpose: adding a photo does not undo the review.
const hashOf = (group, rows) => crypto.createHash('sha1').update(JSON.stringify({
  city: group.city, office: group.office, priceCategory: group.priceCategory, price: group.price,
  rows: rows.map((r) => [String(r._id), r.tracking, r.boxes, r.weight, r.cbm, r.method, r.blocked, r.blockReason, r.ignored, String(r.customer)]),
})).digest('hex');

// One order per (customer, row date, method). Each row of the unknown customer is its own order.
// Staff's choices on a group with the same key are kept: price, city and office, and «reviewed»
// while nothing it covers has changed. A row never joins an order already created.
// splitKeys: the base keys (customer, day, method) staff chose to split, one order per package
// (owner 2026-12-02: some customers want their packages apart even when they arrive the same day)
const buildGroups = async (rows, previousGroups = [], { country, generalPrices, session, splitKeys = [] } = {}) => {
  const general = generalPrices || await ShipmentPrice.find().session(session || null).lean();
  const ids = [...new Set(rows.map((r) => String(r.customer)).filter((id) => id && id !== 'null'))];
  const customers = new Map((await Users.find({ _id: { $in: ids } }).select(USER_FIELDS).session(session || null).lean()).map((u) => [String(u._id), u]));
  const previous = new Map(previousGroups.map((g) => [g.key, typeof g.toObject === 'function' ? g.toObject() : g]));
  const split = new Set(splitKeys.map(String));

  const groups = new Map();
  for (const row of rows) {
    const customer = customers.get(String(row.customer));
    const unknown = !customer || String(customer.customerId).toUpperCase() === UNKNOWN_CUSTOMER_ID;
    const customerKey = unknown ? `${UNKNOWN_CUSTOMER_ID}:${row._id}` : String(customer._id);
    const baseKey = rules.groupKey({ customerKey, date: row.date, method: row.method });
    const separated = !unknown && split.has(baseKey);
    let key = separated ? `${baseKey}|row:${row._id}` : baseKey;
    const createdBefore = previous.get(key);
    if (createdBefore?.orderObjectId && !(createdBefore.rowIds || []).map(String).includes(String(row._id))) key = `${key}|new`;
    if (!groups.has(key)) {
      groups.set(key, { key, baseKey, separated, customer: customer?._id || null, customerId: customer?.customerId || UNKNOWN_CUSTOMER_ID, date: row.date, method: row.method, rows: [] });
    }
    groups.get(key).rows.push(row);
  }
  // A part of a split order (or the order put back together) starts from the choices made on the
  // order it came from: its price, its city
  const previousOf = (group) => previous.get(group.key)
    || previous.get(group.baseKey)
    || previousGroups.map((g) => (typeof g.toObject === 'function' ? g.toObject() : g))
      .find((g) => g.baseKey === group.baseKey && !g.orderObjectId && (g.rowIds || []).some((id) => group.rows.some((r) => String(r._id) === String(id))));

  const result = [...groups.values()].map(({ rows: groupRows, ...group }) => {
    const customer = customers.get(String(group.customer));
    const exact = previous.get(group.key);
    const inherited = exact ? null : previousOf({ ...group, rows: groupRows });
    // Choices carry over; an order's creation, review and photos only stay with the very same order
    const before = exact || (inherited && { priceCategory: inherited.priceCategory, price: inherited.price,
      cityManual: inherited.cityManual, city: inherited.city, office: inherited.office });
    const suffixCity = groupRows.find((r) => r.code?.city)?.code.city;
    const accountCity = rules.cityOfAccount(customer?.city);
    let city = suffixCity || accountCity || 'طرابلس';
    let cityDefaulted = !suffixCity && !accountCity;
    let office = rules.officeOfCity(city);
    if (before?.cityManual) {
      ({ city, office } = before);
      cityDefaulted = false;
    }
    const options = priceOptions(customer, group.method, country, general);
    const kept = before?.priceCategory ? { priceCategory: before.priceCategory, price: before.price } : null;
    const price = kept || { priceCategory: options[0]?.category || '', price: options[0]?.price || 0 };
    const built = {
      ...group, city, cityDefaulted, office, cityManual: !!before?.cityManual, ...price,
      rowIds: groupRows.map((r) => r._id),
      orderObjectId: before?.orderObjectId || null, orderId: before?.orderId || '',
      steps: before?.steps || { created: false, imagesLinked: false, activity: false },
      adminImages: before?.adminImages || [],
    };
    built.reviewedHash = hashOf(built, groupRows);
    built.reviewed = !!before?.reviewed && before.reviewedHash === built.reviewedHash;
    // An error from a failed creation stays until the order changes (fixed) or is reviewed again
    built.error = before && before.reviewedHash === built.reviewedHash ? before.error || '' : '';
    return built;
  });
  // An order whose key changed (another customer, day or method) keeps its admin photos: they go
  // to the order now holding its first row
  const keys = new Set(result.map((g) => g.key));
  previousGroups.forEach((old) => {
    const photos = old.adminImages || [];
    if (keys.has(old.key) || !photos.length) return;
    const target = result.find((g) => (old.rowIds || []).some((id) => g.rowIds.map(String).includes(String(id))));
    if (target) target.adminImages = [...target.adminImages, ...photos.filter((p) => !target.adminImages.some((t) => t.path === p.path))];
  });
  return result;
};

module.exports = { resolveRows, buildGroups, nextGeneratedNumber, loadMappings, UNKNOWN_CUSTOMER_ID, hashOf };
