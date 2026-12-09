// Customer notifications (owner 2026-12-02): marketing sends its own to customers' phones (offers,
// announcements) — to every customer, a city's customers or chosen customers by their codes — and
// both marketing and the analytics page read the log of what was sent (models/pushLog.js).
const Users = require('../models/user');
const PushToken = require('../models/pushToken');
const PushLog = require('../models/pushLog');
const ErrorHandler = require('../utils/errorHandler');
const push = require('../utils/push');

const CLIENTS = { 'roles.isClient': true };
const str = (value, max) => String(value ?? '').trim().slice(0, max);
const escape = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The customers an audience means, and the codes nobody has (for the page to say)
async function resolveAudience(audience = {}) {
  const type = audience.type;
  if (type === 'all') return { type, filter: CLIENTS };
  if (type === 'city') {
    const city = str(audience.city, 60);
    if (!city) throw new ErrorHandler(400, 'Choose the city');
    return { type, city, filter: { ...CLIENTS, city } };
  }
  if (type === 'codes') {
    const codes = [...new Set((Array.isArray(audience.codes) ? audience.codes : String(audience.codes || '').split(/[\s,،]+/))
      .map((c) => str(c, 40).toUpperCase()).filter(Boolean))].slice(0, 500);
    if (!codes.length) throw new ErrorHandler(400, 'Write the customer codes');
    const found = await Users.find({ ...CLIENTS, customerId: { $in: codes.map((c) => new RegExp(`^${escape(c)}$`, 'i')) } }).select('_id customerId').lean();
    const known = new Set(found.map((u) => String(u.customerId).toUpperCase()));
    return { type, codes, filter: { _id: { $in: found.map((u) => u._id) } }, unknownCodes: codes.filter((c) => !known.has(c)) };
  }
  throw new ErrorHandler(400, 'Choose who receives the notification');
}

async function countOf(resolved) {
  const ids = await Users.find(resolved.filter).distinct('_id');
  const withPhones = (await PushToken.distinct('user', { user: { $in: ids } })).length;
  return { ids, customers: ids.length, withPhones };
}

exports.preview = async (req, res, next) => {
  try {
    const resolved = await resolveAudience(req.body?.audience);
    const { customers, withPhones } = await countOf(resolved);
    res.status(200).json({ customers, withPhones, ...(resolved.unknownCodes && { unknownCodes: resolved.unknownCodes }) });
  } catch (error) { next(error); }
};

// Where a tap on the notification opens: a page of the client app, or a web address
const cleanUrl = (url) => {
  const value = str(url, 300) || '/home';
  if (!/^\/[^\s]*$/.test(value) && !/^https?:\/\/[^\s]+$/i.test(value)) throw new ErrorHandler(400, 'The link starts with / for an app page, or with https://');
  return value;
};

exports.send = async (req, res, next) => {
  try {
    const title = str(req.body?.title, 120);
    if (!title) throw new ErrorHandler(400, 'Write the notification title');
    const message = { title, body: str(req.body?.body, 500), url: cleanUrl(req.body?.url), tag: `marketing-${Date.now()}` };
    const resolved = await resolveAudience(req.body?.audience);
    const { ids, customers } = await countOf(resolved);
    if (!customers) throw new ErrorHandler(400, 'No customers match this choice');
    const log = { kind: 'manual', sentBy: req.user._id, customers };
    if (resolved.type === 'all') await push.sendToAll(message, { ...log, audience: { type: 'all' } });
    else await push.sendToUsers(ids, message, { ...log, audience: { type: resolved.type, city: resolved.city, codes: resolved.codes } });
    const entry = await PushLog.findOne({ kind: 'manual', sentBy: req.user._id, tag: message.tag }).sort({ createdAt: -1 }).lean();
    res.status(200).json(entry);
  } catch (error) { next(error); }
};

// The latest notifications sent: all of them (analytics), or marketing's own (kind=manual)
exports.list = async (req, res, next) => {
  try {
    const filter = ['manual', 'auto'].includes(req.query?.kind) ? { kind: req.query.kind } : {};
    const limit = Math.min(Math.max(Number(req.query?.limit) || 50, 1), 200);
    const results = await PushLog.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit)
      .populate('sentBy', 'firstName lastName').populate('users', 'customerId firstName lastName').lean();
    res.status(200).json({ results, pushOn: push.isPushOn() });
  } catch (error) { next(error); }
};
