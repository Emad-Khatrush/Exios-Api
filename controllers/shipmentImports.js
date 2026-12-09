// Smart shipment import (إدخال الشحنات الذكي, owner 2026-12-01): the batch made from the China
// warehouse Excel. Review edits are saved as they happen; nothing is created before full review.
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const ShipmentImport = require('../models/shipmentImport');
const ImportMapping = require('../models/importMapping');
const Users = require('../models/user');
const ShipmentPrice = require('../models/shipmentPrices');
const ErrorHandler = require('../utils/errorHandler');
const { uploadToGoogleCloud, deleteFromGoogleCloud } = require('../utils/googleClould');
const { resolveRows, buildGroups, hashOf, UNKNOWN_CUSTOMER_ID } = require('../utils/shipmentImport/resolve');
const { cityOfAccount } = require('../utils/shipmentImport/rules');
const { priceOptions } = require('../utils/shipmentImport/prices');
const { runCreateJob, blockersOf } = require('../utils/shipmentImport/createJob');
const { runSendJob } = require('../utils/shipmentImport/sendJob');
const whatsapp = require('../utils/whatsappGateway');

const MAX_ROWS = 2000;
const today = () => moment().tz('Africa/Tripoli').format('YYYY-MM-DD');
const nameOf = (user) => [user?.firstName, user?.lastName].filter(Boolean).join(' ');
const num = (value) => (value === '' || value === null || value === undefined || Number.isNaN(Number(value)) ? 0 : Number(value));
const str = (value, max = 300) => String(value ?? '').trim().slice(0, max);

// The row fields the Excel gives; everything else is worked out by resolveRows
const rawRow = (row) => ({
  _id: new mongoose.Types.ObjectId(),
  line: num(row.line), date: str(row.date, 10), rawCode: str(row.rawCode, 60), rawTracking: str(row.rawTracking, 100),
  boxes: num(row.boxes), weight: num(row.weight), cbm: num(row.cbm), rawMethod: str(row.rawMethod, 60), remark2: str(row.remark2, 300),
});

const validRow = (row) => row && /^\d{4}-\d{2}-\d{2}$/.test(str(row.date, 10));

// A job silent this long was cut off (a restart or a deploy): its batch can be taken up again.
// Orders already created are recorded on their groups and are never created twice.
const STALE_MS = 3 * 60 * 1000;
const isStale = (job) => !!job?.running && Date.now() - new Date(job.heartbeatAt || job.startedAt || 0).getTime() > STALE_MS;

const loadDraft = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'دفعة غير صحيحة');
  let batch = await ShipmentImport.findById(id);
  if (!batch) throw new ErrorHandler(404, 'الدفعة غير موجودة');
  if (isStale(batch.job)) {
    await ShipmentImport.updateOne({ _id: batch._id }, {
      $set: { 'job.running': false, ...(batch.status === 'creating' && { status: 'draft' }) }, $inc: { __v: 1 },
    });
    batch = await ShipmentImport.findById(id);
  }
  return batch;
};

// Orders still to create: groups with rows in them and no order yet
const pendingGroups = (batch) => batch.groups.filter((g) => !g.orderObjectId
  && g.rowIds.some((id) => { const row = batch.rows.find((r) => String(r._id) === String(id)); return row && !row.ignored; }));

const assertDraft = (batch) => {
  if (batch.status !== 'draft') throw new ErrorHandler(409, 'أُنشئت طلبيات هذه الدفعة، لا يمكن تعديلها');
};

// The batch as the page reads it: the customers of its rows and the price choices of each order
const view = async (batch) => {
  const doc = typeof batch.toObject === 'function' ? batch.toObject() : batch;
  const ids = [...new Set([...doc.rows.map((r) => String(r.customer)), ...doc.groups.map((g) => String(g.customer))].filter((id) => mongoose.isValidObjectId(id)))];
  const users = await Users.find({ _id: { $in: ids } }).select('customerId firstName lastName city phone specialPrices').lean();
  const general = await ShipmentPrice.find().lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  // The account keeps the app's city code (tripoli...): shown by its Arabic name
  const customers = Object.fromEntries(users.map((u) => [String(u._id), { customerId: u.customerId, name: nameOf(u), city: cityOfAccount(u.city) || '', phone: u.phone ? String(u.phone) : '' }]));
  const options = Object.fromEntries(doc.groups.map((g) => [g.key, priceOptions(byId.get(String(g.customer)), g.method, doc.settings?.country, general)]));
  return { ...doc, customers, priceOptions: options };
};

// Re-resolve every row and rebuild the orders, keeping staff's choices
// Rows of orders already created are left as they are (they would now match their own order)
const rebuild = async (batch) => {
  const created = new Set(batch.groups.filter((g) => g.orderObjectId).flatMap((g) => g.rowIds.map(String)));
  const resolved = await resolveRows(batch.rows.filter((r) => !created.has(String(r._id))), { today: today() });
  const byId = new Map(resolved.map((r) => [String(r._id), r]));
  const rows = batch.rows.map((r) => byId.get(String(r._id)) || r.toObject());
  const groups = await buildGroups(rows, batch.groups, { country: batch.settings?.country, splitKeys: batch.splitKeys || [] });
  batch.rows = rows;
  batch.groups = groups;
};

exports.create = async (req, res, next) => {
  try {
    const { fileName, settings = {}, rows } = req.body || {};
    if (!Array.isArray(rows) || !rows.length) throw new ErrorHandler(400, 'الملف لا يحتوي على شحنات');
    if (rows.length > MAX_ROWS) throw new ErrorHandler(400, `الحد الأقصى ${MAX_ROWS} سطر في الدفعة`);
    if (!rows.every(validRow)) throw new ErrorHandler(400, 'بعض الأسطر بدون تاريخ صحيح');
    const batch = new ShipmentImport({
      createdBy: req.user._id,
      fileName: str(fileName, 200),
      settings: { country: str(settings.country, 60) || 'الصين', activityText: str(settings.activityText, 500) },
      rows: rows.map(rawRow),
    });
    await rebuild(batch);
    await batch.save();
    res.status(200).json(await view(batch));
  } catch (error) { next(error); }
};

exports.list = async (req, res, next) => {
  try {
    const days = Math.min(Math.max(num(req.query?.days) || 30, 1), 365);
    const since = moment().subtract(days, 'days').toDate();
    const batches = await ShipmentImport.find({ createdAt: { $gte: since } }).sort({ createdAt: -1 })
      .select('createdAt createdBy fileName status settings groups.orderObjectId groups.rowIds groups.error messages.status job')
      .populate('createdBy', 'firstName lastName').lean();
    res.status(200).json(batches.map((b) => ({
      _id: b._id, createdAt: b.createdAt, createdBy: nameOf(b.createdBy), fileName: b.fileName, status: b.status, settings: b.settings, job: b.job,
      counts: {
        groups: b.groups.length,
        packages: b.groups.reduce((total, g) => total + (g.rowIds || []).length, 0),
        created: b.groups.filter((g) => g.orderObjectId).length,
        errors: b.groups.filter((g) => g.error).length,
        messages: (b.messages || []).length,
        sent: (b.messages || []).filter((m) => m.status === 'sent').length,
        failed: (b.messages || []).filter((m) => m.status === 'failed').length,
      },
    })));
  } catch (error) { next(error); }
};

exports.get = async (req, res, next) => {
  try {
    res.status(200).json(await view(await loadDraft(req.params.id)));
  } catch (error) { next(error); }
};

// A customer staff picked for a code the system does not know is remembered (ASWAQ → K435)
const rememberCode = async (row, customerId, actor) => {
  const code = row.code || {};
  if (code.unknown || code.partner || customerId === UNKNOWN_CUSTOMER_ID || row.customerDecision !== 'suggested') return;
  const from = String(code.raw || '').replace(/[()（）\s]/g, '').toUpperCase();
  if (!from || from === String(customerId).toUpperCase()) return;
  await ImportMapping.updateOne({ kind: 'code', from }, { $set: { customerId, createdBy: actor._id } }, { upsert: true });
};

const METHOD_RAW = { air: 'AIR', sea: 'SEA', unknown: '-' };

const applyRowEdit = async (row, edit, actor) => {
  if (edit.customerId !== undefined) {
    const customerId = str(edit.customerId, 40).toUpperCase();
    const user = await Users.findOne({ customerId: new RegExp(`^${customerId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('_id customerId').lean();
    if (!user) throw new ErrorHandler(400, `لا يوجد عميل بالكود ${customerId}`);
    await rememberCode(row, user.customerId, actor);
    Object.assign(row, { customer: user._id, customerLocked: true, customerDecision: String(user.customerId).toUpperCase() === UNKNOWN_CUSTOMER_ID ? 'unknown' : 'manual', suggestions: [] });
  }
  if (edit.tracking !== undefined) Object.assign(row, { tracking: str(edit.tracking, 120), trackingEdited: !!str(edit.tracking, 120) });
  ['boxes', 'weight', 'cbm'].forEach((field) => { if (edit[field] !== undefined) row[field] = num(edit[field]); });
  if (edit.method !== undefined && METHOD_RAW[edit.method]) row.rawMethod = METHOD_RAW[edit.method];
  if (edit.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(str(edit.date, 10))) row.date = str(edit.date, 10);
  if (edit.blocked !== undefined || edit.blockReason !== undefined) {
    Object.assign(row, { blockEdited: true, blocked: edit.blocked !== undefined ? !!edit.blocked : row.blocked, blockReason: edit.blockReason !== undefined ? str(edit.blockReason, 500) : row.blockReason });
  }
  ['manualIgnored', 'forceDuplicate', 'noImagesOk'].forEach((field) => { if (edit[field] !== undefined) row[field] = !!edit[field]; });
};

// One review edit. Saves that overlap (another edit, a photo, a second person) make the save
// fail on the batch's version: it is then read again and the edit applied again.
const applyPatch = async (batch, body, actor) => {
  assertDraft(batch);
  const { rows = [], groups = [], addRows = [], removeRowIds = [], settings, split = [] } = body || {};
  if (settings) {
    if (settings.country !== undefined) batch.settings.country = str(settings.country, 60) || batch.settings.country;
    if (settings.activityText !== undefined) batch.settings.activityText = str(settings.activityText, 500);
  }
  // The rows of an order already created stay as they are (a batch back in review after an error)
  const createdRows = new Set(batch.groups.filter((g) => g.orderObjectId).flatMap((g) => g.rowIds.map(String)));
  if ([...rows.map((r) => r?._id), ...removeRowIds].some((id) => createdRows.has(String(id)))) throw new ErrorHandler(409, 'هذه الطلبية أُنشئت، عدّلها من صفحة الفاتورة');
  for (const edit of rows) {
    const row = batch.rows.id(edit?._id);
    if (!row) throw new ErrorHandler(404, 'سطر غير موجود في الدفعة');
    await applyRowEdit(row, edit, actor);
  }
  const removing = new Set(removeRowIds.map(String));
  const removedImages = batch.rows.filter((r) => removing.has(String(r._id))).flatMap((r) => (r.images || []).map((i) => i.path));
  batch.rows = batch.rows.filter((r) => !removing.has(String(r._id)));
  if (!addRows.every(validRow)) throw new ErrorHandler(400, 'السطر الجديد يحتاج تاريخًا');
  addRows.forEach((row) => batch.rows.push(rawRow(row)));
  // Choices on an order are set before rebuilding, so the rebuild keeps them
  for (const edit of groups) {
    const group = batch.groups.find((g) => g.key === edit?.key);
    if (!group) throw new ErrorHandler(404, 'طلبية غير موجودة في الدفعة');
    if (edit.priceCategory !== undefined) group.priceCategory = str(edit.priceCategory, 60);
    if (edit.price !== undefined) group.price = Math.max(num(edit.price), 0);
    if (edit.city !== undefined) Object.assign(group, { city: str(edit.city, 60), cityManual: true });
    if (edit.office !== undefined) Object.assign(group, { office: str(edit.office, 40), cityManual: true });
  }
  // One order per package, or all of a customer's packages of the day in one (owner 2026-12-02)
  for (const choice of Array.isArray(split) ? split : []) {
    const baseKey = str(choice?.baseKey, 300);
    // A draft saved before splitting existed has no baseKey yet: its key is the same
    const its = batch.groups.filter((g) => (g.baseKey || g.key) === baseKey);
    if (!its.length) throw new ErrorHandler(404, 'طلبية غير موجودة في الدفعة');
    if (its.some((g) => g.orderObjectId)) throw new ErrorHandler(409, 'أُنشئت طلبية من هذه الطرود، لا يمكن فصلها أو دمجها');
    const keys = new Set((batch.splitKeys || []).map(String));
    if (choice.separate) keys.add(baseKey); else keys.delete(baseKey);
    batch.splitKeys = [...keys];
  }
  await rebuild(batch);
  // «Reviewed» marks the order as the reviewer saw it (hash): changed since, it stays unreviewed
  for (const edit of groups.filter((g) => g.reviewed !== undefined)) {
    const group = batch.groups.find((g) => g.key === edit.key);
    if (!group) continue;
    if (!edit.reviewed) { group.reviewed = false; continue; }
    if (edit.hash && edit.hash !== group.reviewedHash) continue;
    Object.assign(group, { reviewed: true, error: '' });
  }
  // Nothing left to create after a partial run: the orders made can go on to their messages
  if (!pendingGroups(batch).length && batch.groups.some((g) => g.orderObjectId)) batch.status = 'created';
  return removedImages;
};

exports.patch = async (req, res, next) => {
  try {
    for (let attempt = 1; ; attempt++) {
      const batch = await loadDraft(req.params.id);
      try {
        const removedImages = await applyPatch(batch, req.body, req.user);
        await batch.save();
        for (const path of removedImages) await deleteFromGoogleCloud(path).catch(() => {});
        return res.status(200).json(await view(batch));
      } catch (error) {
        if (error?.name !== 'VersionError' || attempt >= 5) throw error;
      }
    }
  } catch (error) { next(error); }
};

// Photos go in with one atomic update that moves the batch's version on, so a review save read
// before them is read again rather than writing over them
exports.uploadFiles = async (req, res, next) => {
  try {
    const batch = await loadDraft(req.params.id);
    assertDraft(batch);
    // A package's photos (rowId) or the order's admin photos (groupKey)
    const rowId = req.body?.rowId;
    const groupKey = req.body?.groupKey;
    if (groupKey ? !batch.groups.some((g) => g.key === groupKey) : !batch.rows.id(rowId)) throw new ErrorHandler(404, 'الطرد أو الطلبية غير موجودة في الدفعة');
    if (!req.files?.length) throw new ErrorHandler(400, 'اختر صورة واحدة على الأقل');
    const images = [];
    for (const file of req.files) {
      const uploaded = await uploadToGoogleCloud(file, 'exios-admin-invoices', { variants: true });
      images.push({
        path: uploaded.publicUrl, filename: uploaded.filename, folder: uploaded.folder, bytes: uploaded.bytes, fileType: file.mimetype,
        ...(uploaded.thumb && { thumb: uploaded.thumb }), ...(uploaded.preview && { preview: uploaded.preview }),
      });
    }
    const saved = groupKey
      ? await ShipmentImport.updateOne({ _id: batch._id, status: 'draft', 'groups.key': groupKey }, { $push: { 'groups.$.adminImages': { $each: images } }, $inc: { __v: 1 } })
      : await ShipmentImport.updateOne({ _id: batch._id, status: 'draft', 'rows._id': rowId }, { $push: { 'rows.$.images': { $each: images } }, $inc: { __v: 1 } });
    if (!saved.modifiedCount) {
      for (const image of images) await deleteFromGoogleCloud(image.path).catch(() => {});
      throw new ErrorHandler(409, 'تغيّرت الدفعة أثناء الرفع، أعد رفع الصور');
    }
    res.status(200).json(await view(await ShipmentImport.findById(batch._id)));
  } catch (error) { next(error); }
};

exports.deleteFile = async (req, res, next) => {
  try {
    const batch = await loadDraft(req.params.id);
    assertDraft(batch);
    const group = req.body?.groupKey ? batch.groups.find((g) => g.key === req.body.groupKey) : null;
    const row = group ? null : batch.rows.id(req.body?.rowId);
    const image = (group ? group.adminImages : row?.images || []).find((i) => i.path === req.body?.path);
    if (!image) throw new ErrorHandler(404, 'الصورة غير موجودة');
    if (group) await ShipmentImport.updateOne({ _id: batch._id, 'groups.key': group.key }, { $pull: { 'groups.$.adminImages': { path: image.path } }, $inc: { __v: 1 } });
    else await ShipmentImport.updateOne({ _id: batch._id, 'rows._id': row._id }, { $pull: { 'rows.$.images': { path: image.path } }, $inc: { __v: 1 } });
    await deleteFromGoogleCloud(image.path).catch(() => {});
    res.status(200).json(await view(await ShipmentImport.findById(batch._id)));
  } catch (error) { next(error); }
};

exports.listMappings = async (req, res, next) => {
  try {
    res.status(200).json(await ImportMapping.find().sort({ kind: 1, from: 1 }).lean());
  } catch (error) { next(error); }
};

exports.saveMapping = async (req, res, next) => {
  try {
    const kind = req.body?.kind;
    const from = str(req.body?.from, 40).toUpperCase();
    const customerId = str(req.body?.customerId, 40).toUpperCase();
    if (!['prefix', 'code'].includes(kind) || !from || !customerId) throw new ErrorHandler(400, 'بيانات الربط غير مكتملة');
    if (!await Users.exists({ customerId: new RegExp(`^${customerId}$`, 'i') })) throw new ErrorHandler(400, `لا يوجد عميل بالكود ${customerId}`);
    // The first partner prefix saved replaces the built-in ones, so those are saved with it
    if (kind === 'prefix' && !await ImportMapping.exists({ kind: 'prefix' })) {
      await ImportMapping.insertMany([{ kind: 'prefix', from: 'WLZ-', customerId: 'N999' }, { kind: 'prefix', from: 'WLT-', customerId: 'N999' }].filter((m) => m.from !== from));
    }
    await ImportMapping.updateOne({ kind, from }, { $set: { customerId, createdBy: req.user._id } }, { upsert: true });
    res.status(200).json(await ImportMapping.find().sort({ kind: 1, from: 1 }).lean());
  } catch (error) { next(error); }
};

// Create the orders (owner 2026-12-01): only once every order is reviewed and every decision made.
// Answers at once; the page follows the progress (Heroku stops a request after 30 seconds).
exports.startCreate = async (req, res, next) => {
  try {
    const batch = await loadDraft(req.params.id);
    assertDraft(batch);
    const blockers = blockersOf(batch.toObject());
    if (blockers.length) throw new ErrorHandler(409, blockers.join('، '));
    const claimed = await ShipmentImport.updateOne({ _id: batch._id, status: 'draft', 'job.running': { $ne: true } }, { $set: { 'job.running': true, 'job.kind': 'create' } });
    if (!claimed.modifiedCount) throw new ErrorHandler(409, 'الإنشاء يعمل الآن');
    res.status(202).json({ status: 'creating' });
    runCreateJob(batch._id, req.user).catch((error) => console.error('shipment import create', batch._id, error));
  } catch (error) { next(error); }
};

const SENDABLE = ['created', 'sending', 'done'];

// Start or go on with the batch's WhatsApp messages (after the orders are created)
exports.startSend = async (req, res, next) => {
  try {
    const batch = await loadDraft(req.params.id);
    if (!SENDABLE.includes(batch.status)) throw new ErrorHandler(409, 'أنشئ الطلبيات أولاً');
    const pending = batch.messages.filter((m) => m.status === 'pending');
    if (!pending.length) throw new ErrorHandler(409, 'لا توجد رسائل بانتظار الإرسال');
    if (pending.some((m) => !String(m.text || '').trim())) throw new ErrorHandler(409, 'بعض الرسائل بدون نص');
    if (!whatsapp.isReady()) throw new ErrorHandler(503, whatsapp.notReadyReason());
    const claimed = await ShipmentImport.updateOne({ _id: batch._id, 'job.running': { $ne: true } }, { $set: { 'job.running': true, 'job.kind': 'send' } });
    if (!claimed.modifiedCount) throw new ErrorHandler(409, 'الإرسال يعمل الآن');
    res.status(202).json({ status: 'sending' });
    runSendJob(batch._id).catch((error) => console.error('shipment import send', batch._id, error));
  } catch (error) { next(error); }
};

// Edit a message before it goes, skip it (a failed one too), put a failed one back in the queue, or
// send a sent one again (owner 2026-12-09). Once every message is sent or skipped the batch is done,
// as if all were sent; a message put back in the queue opens a done batch again.
exports.patchMessage = async (req, res, next) => {
  try {
    const batch = await loadDraft(req.params.id);
    const message = batch.messages.id(req.params.messageId);
    if (!message) throw new ErrorHandler(404, 'الرسالة غير موجودة');
    const { text, status } = req.body || {};
    // A sent message only goes back in the queue to be sent again
    if (message.status === 'sent' && status !== 'pending') throw new ErrorHandler(409, 'أُرسلت هذه الرسالة');
    if (text !== undefined) message.text = String(text).slice(0, 6000);
    if (status !== undefined) {
      if (!['pending', 'skipped'].includes(status)) throw new ErrorHandler(400, 'حالة غير صحيحة');
      Object.assign(message, { status, error: '' });
    }
    if (SENDABLE.includes(batch.status)) {
      const open = batch.messages.some((m) => m.status === 'pending' || m.status === 'failed');
      if (!open) batch.status = 'done';
      else if (batch.status === 'done') batch.status = 'sending';
    }
    await batch.save();
    res.status(200).json(await view(batch));
  } catch (error) { next(error); }
};

// Delete a whole batch (owner 2026-12-01) with the photos uploaded for it. Only while none of its
// orders exists: a batch that created orders is their record and stays.
exports.remove = async (req, res, next) => {
  try {
    const batch = await loadDraft(req.params.id);
    if (batch.job?.running) throw new ErrorHandler(409, 'الدفعة قيد التنفيذ الآن، انتظر حتى تنتهي');
    if (batch.groups.some((g) => g.orderObjectId)) throw new ErrorHandler(409, 'أُنشئت طلبيات من هذه الدفعة، لا يمكن حذفها. ألغِ الطلبيات من صفحاتها إن لزم');
    // Checked again in the delete itself: no job started and no order created in the meantime
    const deleted = await ShipmentImport.deleteOne({ _id: batch._id, 'job.running': { $ne: true }, 'groups.orderObjectId': { $not: { $type: 'objectId' } } });
    if (!deleted.deletedCount) throw new ErrorHandler(409, 'تغيّرت الدفعة الآن، أعد المحاولة');
    const paths = [...batch.rows.flatMap((r) => (r.images || []).map((i) => i.path)), ...batch.groups.flatMap((g) => (g.adminImages || []).map((i) => i.path))];
    for (const path of paths) await deleteFromGoogleCloud(path).catch(() => {});
    res.status(200).json({ deleted: true });
  } catch (error) { next(error); }
};

exports.loadDraft = loadDraft;
exports.view = view;
