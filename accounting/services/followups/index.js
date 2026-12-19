// Customer follow-up calls (owner 2026-12-15). Every morning the rules (rules.js) pick the customers
// who need a call and the planner (plan.js) gives each to an employee; employees log each call; the
// manager sees whether calling brings customers back compared with the 10% left uncalled (results.js).
// Manual campaigns turn a list from the customer analyses into calls with their own goal and script.
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const ErrorHandler = require('../../../utils/errorHandler');
const User = require('../../../models/user');
const { loadDataset } = require('../customerAnalytics/dataset');
const { TZ, DAY_MS } = require('../customerAnalytics/util');
const { REASONS, AUTO_REASONS, OUTCOMES, COMPLAINTS, DEFAULT_SETTINGS } = require('./defaults');
const { candidates, contactOf, officeOf } = require('./rules');
const { plan, pickAssignee } = require('./plan');
const { factsFor } = require('./guide');
const { profileOf } = require('./profile');
const { effect, holdoutRate, callMetrics, employeeStats, employeeStatus, summaryText, returnedAfter, MIN_SAMPLE } = require('./results');
const { FollowupTask, FollowupCampaign, FollowupBlock, FollowupRun } = require('./models');

const PERMISSION = 'followups';
const fullName = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ');
const bad = (message) => new ErrorHandler(400, message);
const notFound = () => new ErrorHandler(404, 'المهمة غير موجودة');

// ---- Settings -------------------------------------------------------------------------------------

const settingsColl = () => mongoose.connection.db.collection('followupsettings');

function merge(saved = {}) {
  const out = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  for (const key of ['holdoutPct', 'quietDays', 'maxTries', 'successDays', 'runHour', 'benghaziCities']) if (saved[key] != null) out[key] = saved[key];
  for (const reason of AUTO_REASONS) {
    Object.assign(out.rules[reason], saved.rules?.[reason] || {});
    Object.assign(out.scripts[reason], saved.scripts?.[reason] || {});
  }
  return out;
}

async function getSettings() {
  return merge((await settingsColl().findOne({ _id: 'main' }))?.settings);
}

const intIn = (value, min, max, message) => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(n) || n < min || n > max) throw bad(message);
  return n;
};
const cleanText = (value, max) => String(value ?? '').trim().slice(0, max);
const cleanPoints = (points) => (Array.isArray(points) ? points.map((p) => cleanText(p, 300)).filter(Boolean).slice(0, 10) : []);

async function putSettings(body = {}, { userId } = {}) {
  const current = (await settingsColl().findOne({ _id: 'main' }))?.settings || {};
  const next = JSON.parse(JSON.stringify(current));
  const limits = {
    holdoutPct: [0, 30, 'نسبة مجموعة المقارنة بين 0 و30'],
    // At least the week the rules look back, else the same event could be called twice
    quietDays: [7, 90, 'مدة عدم الإزعاج بين 7 و90 يوماً'],
    maxTries: [1, 10, 'عدد المحاولات بين 1 و10'],
    successDays: [7, 90, 'مدة قياس الرجوع بين 7 و90 يوماً'],
    runHour: [0, 23, 'ساعة التشغيل بين 0 و23'],
  };
  for (const [key, [min, max, message]] of Object.entries(limits)) if (body[key] != null) next[key] = intIn(body[key], min, max, message);
  if (body.benghaziCities != null) {
    if (!Array.isArray(body.benghaziCities)) throw bad('قائمة المدن غير صالحة');
    next.benghaziCities = [...new Set(body.benghaziCities.map((c) => cleanText(c, 40).toLowerCase()).filter(Boolean))].slice(0, 50);
  }
  for (const reason of AUTO_REASONS) {
    const rule = body.rules?.[reason];
    if (rule) {
      next.rules = next.rules || {};
      const r = { ...(next.rules[reason] || {}) };
      if (rule.enabled != null) r.enabled = !!rule.enabled;
      if (rule.dueDays != null) r.dueDays = intIn(rule.dueDays, 1, 30, 'مهلة المهمة بين 1 و30 يوماً');
      if (rule.afterDays != null && DEFAULT_SETTINGS.rules[reason].afterDays != null) r.afterDays = intIn(rule.afterDays, 1, 60, 'عدد الأيام بين 1 و60');
      if (rule.maxRating != null && reason === 'lowRating') r.maxRating = intIn(rule.maxRating, 1, 4, 'حد التقييم بين 1 و4');
      next.rules[reason] = r;
    }
    const script = body.scripts?.[reason];
    if (script) {
      next.scripts = next.scripts || {};
      const s = { ...(next.scripts[reason] || {}) };
      if (script.goal != null) s.goal = cleanText(script.goal, 500);
      if (script.points != null) s.points = cleanPoints(script.points);
      next.scripts[reason] = s;
    }
  }
  await settingsColl().updateOne({ _id: 'main' }, { $set: { settings: next, updatedAt: new Date(), updatedBy: userId || null } }, { upsert: true });
  return merge(next);
}

// ---- Shared reads ---------------------------------------------------------------------------------

// The staff given the follow-up permission (not admins unless ticked for them)
async function holders() {
  const users = await User.find({
    isCanceled: { $ne: true },
    $or: [{ 'roles.isAdmin': true }, { 'roles.isEmployee': true }, { 'roles.isAccountant': true }],
    'staffAccess.permissions': PERMISSION,
  }, { firstName: 1, lastName: 1, office: 1 }).lean();
  return users.map((u) => ({ id: String(u._id), office: u.office || null, name: fullName(u) }));
}

// The ratings since a date: the average of the rating questions and what was written
async function readRatings(since) {
  const rows = await mongoose.connection.db.collection('orderratings')
    .find({ createdAt: { $gte: since } }, { projection: { user: 1, createdAt: 1, questions: 1 } }).toArray();
  const out = [];
  for (const row of rows) {
    const values = (row.questions || []).filter((q) => q.type === 'rating' && Number.isFinite(Number(q.value))).map((q) => Number(q.value));
    if (!row.user || !values.length) continue;
    const comment = (row.questions || []).filter((q) => q.type === 'text' && String(q.value || '').trim()).map((q) => String(q.value).trim()).join(' — ');
    out.push({ user: String(row.user), at: row.createdAt, value: Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10, comment });
  }
  return out;
}

// These customers' earlier tasks, plus every other open task so each employee's real load counts
async function existingFor(ids) {
  const fields = { customer: 1, reason: 1, status: 1, createdAt: 1, lastContactAt: 1, holdout: 1, assignee: 1 };
  const [own, openLoad] = await Promise.all([
    FollowupTask.find({ customer: { $in: ids } }, fields).lean(),
    FollowupTask.find({ status: 'open', assignee: { $ne: null } }, fields).lean(),
  ]);
  const known = new Set(own.map((t) => String(t._id)));
  return [...own, ...openLoad.filter((t) => !known.has(String(t._id))).map((t) => ({ ...t, customer: `load:${t._id}` }))];
}

// What each customer ordered and when, for the sales that followed a call
const salesByCustomer = (dataset) => new Map(dataset.customers.map((c) => [c.id, c.orders.map((o) => ({ at: o.at, valueCents: o.valueCents, shippingCents: o.shippingCents }))]));
const ordersByCustomer = (dataset) => new Map(dataset.customers.map((c) => [c.id, c.orders.map((o) => o.at)]));
const countBy = (rows, key) => rows.reduce((acc, r) => ({ ...acc, [r[key]]: (acc[r[key]] || 0) + 1 }), {});

async function insertTasks(tasks) {
  if (!tasks.length) return [];
  try {
    return await FollowupTask.insertMany(tasks, { ordered: false });
  } catch (error) {
    // A task made by a run at the same moment (its key is unique): keep the others. Anything else fails the run.
    const errors = error.writeErrors ? [].concat(error.writeErrors) : [];
    const duplicates = error.code === 11000 || (errors.length && errors.every((e) => (e.code ?? e.err?.code) === 11000));
    if (duplicates) return error.insertedDocs || [];
    throw error;
  }
}

// Open tasks of someone who no longer has the permission (left, or taken off): to the least busy
async function reassignOrphans(people) {
  const ids = new Set(people.map((h) => h.id));
  const open = await FollowupTask.find({ status: 'open' }, { assignee: 1, office: 1 }).lean();
  const load = new Map();
  for (const t of open) if (t.assignee && ids.has(String(t.assignee))) load.set(String(t.assignee), (load.get(String(t.assignee)) || 0) + 1);
  let moved = 0;
  for (const t of open) {
    if (t.assignee && ids.has(String(t.assignee))) continue;
    const to = pickAssignee({ madeBy: null, office: t.office }, people, load);
    if (!to) continue;
    load.set(to, (load.get(to) || 0) + 1);
    await FollowupTask.updateOne({ _id: t._id, status: 'open' }, { $set: { assignee: to } });
    moved += 1;
  }
  return moved;
}

// ---- The daily run --------------------------------------------------------------------------------

async function runDaily({ now = new Date(), dryRun = false, by = null } = {}) {
  const day = moment(now).tz(TZ).format('YYYY-MM-DD');
  const run = dryRun ? null : await FollowupRun.create({ day, status: 'running', startedAt: new Date(), by });
  try {
    const settings = await getSettings();
    const dataset = await loadDataset({ fresh: true });
    const ratings = await readRatings(new Date(now.getTime() - 8 * DAY_MS));
    const cands = candidates(dataset, { now, settings, ratings });
    const ids = cands.map((c) => c.customerId);
    const [existing, blocks, people] = await Promise.all([
      existingFor(ids),
      FollowupBlock.find({ customer: { $in: ids } }, { customer: 1 }).lean(),
      holders(),
    ]);
    const { tasks, skipped } = plan(cands, { now, settings, existing, blocked: new Set(blocks.map((b) => String(b.customer))), holders: people });
    const called = tasks.filter((t) => !t.holdout);
    const names = new Map(people.map((h) => [h.id, h.name]));
    const result = {
      day,
      created: countBy(tasks, 'reason'),
      holdout: tasks.length - called.length,
      skipped,
      unassigned: called.filter((t) => !t.assignee).length,
      byEmployee: Object.entries(countBy(called.filter((t) => t.assignee), 'assignee'))
        .map(([id, n]) => ({ id, name: names.get(id) || '', tasks: n }))
        .sort((a, b) => b.tasks - a.tasks || a.id.localeCompare(b.id)),
    };
    if (dryRun) return { ...result, dryRun: true };
    const inserted = await insertTasks(tasks);
    result.created = countBy(inserted, 'reason');
    result.reassigned = await reassignOrphans(people);
    await FollowupRun.updateOne({ _id: run._id }, { $set: { status: 'done', finishedAt: new Date(), created: result.created, holdout: result.holdout, skipped, unassigned: result.unassigned, reassigned: result.reassigned } });
    return result;
  } catch (error) {
    if (run) await FollowupRun.updateOne({ _id: run._id }, { $set: { status: 'failed', finishedAt: new Date(), error: error.message } });
    throw error;
  }
}

// ---- The employee's page --------------------------------------------------------------------------

const outcomeLabel = new Map(OUTCOMES.map((o) => [o.key, o.label]));

// What the card shows besides the task: the customer's orders, city and earlier calls
// withProfile: the customer's profile (profile.js), for the cards still to call
async function enrich(tasks, dataset, { withProfile = false, now = new Date() } = {}) {
  const byId = new Map(dataset.customers.map((c) => [c.id, c]));
  const customers = [...new Set(tasks.map((t) => String(t.customer)))];
  const earlier = await FollowupTask.find({ customer: { $in: customers }, 'calls.0': { $exists: true } }, { customer: 1, calls: 1, reason: 1 }).lean();
  const callers = await User.find({ _id: { $in: [...new Set(earlier.flatMap((t) => t.calls.map((c) => String(c.by))).filter((id) => mongoose.isValidObjectId(id)))] } }, { firstName: 1, lastName: 1 }).lean();
  const callerName = new Map(callers.map((u) => [String(u._id), fullName(u)]));
  return tasks.map((t) => {
    const c = byId.get(String(t.customer));
    const last = c?.orders[c.orders.length - 1];
    const history = earlier.filter((e) => String(e.customer) === String(t.customer) && String(e._id) !== String(t._id))
      .flatMap((e) => e.calls.map((call) => ({ at: call.at, outcome: call.outcome, outcomeLabel: outcomeLabel.get(call.outcome) || call.outcome, note: call.note || '', by: callerName.get(String(call.by)) || '' })))
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .slice(0, 10);
    return {
      ...t,
      reasonLabel: REASONS[t.reason] || t.reason,
      customerInfo: c ? { orders: c.orders.length, lastOrderAt: last?.at || null, city: c.city || null } : null,
      ...(withProfile && { profile: c ? profileOf(c, { now }) : null }),
      history,
      calls: (t.calls || []).map((call) => ({ ...call, outcomeLabel: outcomeLabel.get(call.outcome) || call.outcome })),
    };
  });
}

async function statsFor(filter, now) {
  const settings = await getSettings();
  const since = new Date(now.getTime() - 180 * DAY_MS);
  const [dataset, tasks] = await Promise.all([
    loadDataset(),
    FollowupTask.find({ createdAt: { $gte: since }, ...filter }, { customer: 1, reason: 1, campaign: 1, holdout: 1, status: 1, assignee: 1, createdAt: 1, dueAt: 1, doneAt: 1, 'calls.at': 1, 'calls.outcome': 1 }).lean(),
  ]);
  return { settings, dataset, tasks, ordersBy: ordersByCustomer(dataset) };
}

async function mine(user, { now = new Date() } = {}) {
  const me = String(user._id);
  const { settings, dataset, tasks: all, ordersBy } = await statsFor({}, now);
  const base = holdoutRate(effect(all, ordersBy, { now, successDays: settings.successDays }));
  const myTasks = all.filter((t) => String(t.assignee) === me);
  const stats = employeeStats(myTasks, ordersBy, { now, successDays: settings.successDays }).get(me)
    || { tasks: 0, done: 0, overdue: 0, judged: 0, returned: 0, rate: null, avgHours: null };
  const status = stats.tasks ? employeeStatus(stats, { holdoutRate: base }) : null;
  const salesBy = salesByCustomer(dataset);

  const open = await FollowupTask.find({ assignee: user._id, status: 'open' }).sort({ dueAt: 1 }).lean();
  const bucket = (t) => (t.dueAt && new Date(t.dueAt) < now ? 'overdue' : t.startAt && new Date(t.startAt) > now ? 'later' : 'now');
  const order = { overdue: 0, now: 1, later: 2 };
  const openRows = (await enrich(open, dataset, { withProfile: true, now })).map((t) => ({ ...t, bucket: bucket(t) })).sort((a, b) => order[a.bucket] - order[b.bucket] || new Date(a.dueAt) - new Date(b.dueAt));

  const done = await FollowupTask.find({ assignee: user._id, status: 'done', doneAt: { $gte: new Date(now.getTime() - 60 * DAY_MS) } }).sort({ doneAt: -1 }).limit(100).lean();
  const history = (await enrich(done, dataset)).map((t) => {
    const from = t.calls?.[0]?.at || t.doneAt;
    return { ...t, returned: returnedAfter(ordersBy, t.customer, from, settings.successDays) };
  });
  const monthAgo = now.getTime() - 30 * DAY_MS;
  const tiles = {
    open: openRows.length,
    todo: openRows.filter((t) => t.bucket !== 'later').length,
    overdue: openRows.filter((t) => t.bucket === 'overdue').length,
    doneWeek: done.filter((t) => new Date(t.doneAt).getTime() >= now.getTime() - 7 * DAY_MS).length,
    returned30: history.filter((t) => t.returned && new Date(t.calls?.[0]?.at || t.doneAt).getTime() >= monthAgo).length,
  };
  return {
    tiles,
    stats,
    status,
    summary: summaryText(stats, { holdoutRate: base }),
    holdoutRate: base,
    tasks: openRows,
    history,
    outcomes: OUTCOMES,
    complaints: COMPLAINTS,
    successDays: settings.successDays,
    maxTries: settings.maxTries,
    // My rates beside the whole team's, over the last 180 days
    metrics: {
      me: callMetrics(myTasks, salesBy, { now, successDays: settings.successDays }),
      team: callMetrics(all.filter((t) => t.assignee), salesBy, { now, successDays: settings.successDays }),
      holdoutRate: base,
      minSample: MIN_SAMPLE,
    },
  };
}

// The task an employee may act on: their own; a manager: any. Never a comparison task.
async function actionable(id, user, { manager }) {
  if (!mongoose.isValidObjectId(id)) throw notFound();
  const task = await FollowupTask.findOne({ _id: id, status: 'open' });
  if (!task || (!manager && String(task.assignee) !== String(user._id))) throw notFound();
  return task;
}

async function logCall(id, user, body = {}, { manager = false, now = new Date() } = {}) {
  const outcome = OUTCOMES.find((o) => o.key === body.outcome);
  if (!outcome) throw bad('اختر نتيجة الاتصال');
  if (outcome.key === 'complained' && !COMPLAINTS[body.complaint]) throw bad('اختر سبب الشكوى');
  const task = await actionable(id, user, { manager });
  const settings = await getSettings();
  task.calls.push({ at: now, by: user._id, outcome: outcome.key, complaint: outcome.key === 'complained' ? body.complaint : undefined, note: cleanText(body.note, 1000) });
  task.lastContactAt = now;
  const tries = task.calls.filter((c) => c.outcome === 'noAnswer').length;
  if (outcome.closes || tries >= settings.maxTries) {
    task.status = 'done';
    task.doneAt = now;
  } else {
    // No answer: back tomorrow (not straight away), due by the end of tomorrow
    const tomorrow = moment(now).tz(TZ).add(1, 'day');
    task.startAt = tomorrow.clone().startOf('day').toDate();
    task.dueAt = tomorrow.clone().endOf('day').toDate();
  }
  await task.save();
  if (outcome.key === 'doNotCall') {
    await FollowupBlock.updateOne({ customer: task.customer }, { $setOnInsert: { customer: task.customer, by: user._id, note: cleanText(body.note, 1000) } }, { upsert: true });
    await FollowupTask.updateMany({ customer: task.customer, status: 'open', _id: { $ne: task._id } }, { $set: { status: 'done', doneAt: now } });
  }
  return task.toObject();
}

const MAX_POSTPONE_DAYS = 30;

async function postpone(id, user, body = {}, { manager = false, now = new Date() } = {}) {
  const day = moment.tz(String(body.to || ''), 'YYYY-MM-DD', true, TZ);
  if (!day.isValid()) throw bad('اختر تاريخاً صحيحاً');
  if (day.clone().endOf('day').toDate() < now) throw bad('التاريخ يجب أن يكون اليوم أو بعده');
  if (day.clone().startOf('day').toDate() > moment(now).tz(TZ).add(MAX_POSTPONE_DAYS, 'days').endOf('day').toDate()) throw bad(`التأجيل حتى ${MAX_POSTPONE_DAYS} يوماً على الأكثر`);
  const task = await actionable(id, user, { manager });
  task.startAt = day.clone().startOf('day').toDate();
  task.dueAt = day.clone().endOf('day').toDate();
  await task.save();
  return task.toObject();
}

// ---- The manager's page ---------------------------------------------------------------------------

const STATUS_LABEL = { good: 'جيد', watch: 'انتبه', help: 'يحتاج مساعدة' };

async function overview({ now = new Date() } = {}) {
  const { settings, tasks, ordersBy } = await statsFor({}, now);
  const effects = effect(tasks, ordersBy, { now, successDays: settings.successDays });
  const base = holdoutRate(effects);
  const stats = employeeStats(tasks, ordersBy, { now, successDays: settings.successDays });
  const people = await holders();
  const ids = new Set([...people.map((h) => h.id), ...stats.keys()]);
  const extra = await User.find({ _id: { $in: [...ids].filter((id) => !people.some((h) => h.id === id)) } }, { firstName: 1, lastName: 1 }).lean();
  const names = new Map([...people.map((h) => [h.id, h.name]), ...extra.map((u) => [String(u._id), fullName(u)])]);
  const employees = [...ids].map((id) => {
    const s = stats.get(id) || { tasks: 0, done: 0, overdue: 0, judged: 0, returned: 0, rate: null, avgHours: null };
    const status = s.tasks ? employeeStatus(s, { holdoutRate: base }) : null;
    return { id, name: names.get(id) || '', hasPermission: people.some((h) => h.id === id), ...s, status, statusLabel: status ? STATUS_LABEL[status] : null, summary: summaryText(s, { holdoutRate: base }) };
  }).sort((a, b) => b.tasks - a.tasks || a.name.localeCompare(b.name));
  const [open, overdue, unassigned, lastRun, lastSuccess] = await Promise.all([
    FollowupTask.countDocuments({ status: 'open' }),
    FollowupTask.countDocuments({ status: 'open', dueAt: { $lt: now } }),
    FollowupTask.countDocuments({ status: 'open', assignee: null }),
    FollowupRun.findOne({ dryRun: { $ne: true } }).sort({ startedAt: -1 }).lean(),
    FollowupRun.findOne({ dryRun: { $ne: true }, status: 'done' }).sort({ startedAt: -1 }).lean(),
  ]);
  return {
    effects: Object.fromEntries(Object.entries(effects).map(([reason, r]) => [reason, { ...r, label: REASONS[reason] || reason }])),
    holdoutRate: base,
    employees,
    counts: { open, overdue, unassigned },
    lastRun,
    lastSuccess,
    successDays: settings.successDays,
    holdoutPct: settings.holdoutPct,
  };
}

async function listTasks(query = {}, { now = new Date() } = {}) {
  const filter = {};
  if (query.status && ['open', 'done', 'holdout'].includes(query.status)) filter.status = query.status;
  if (query.status === 'overdue') Object.assign(filter, { status: 'open', dueAt: { $lt: now } });
  if (query.reason && REASONS[query.reason]) filter.reason = query.reason;
  if (query.assignee === 'none') filter.assignee = null;
  else if (mongoose.isValidObjectId(query.assignee)) filter.assignee = query.assignee;
  if (mongoose.isValidObjectId(query.campaign)) filter.campaign = query.campaign;
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  const page = Math.max(Number(query.page) || 1, 1);
  const [total, rows] = await Promise.all([
    FollowupTask.countDocuments(filter),
    FollowupTask.find(filter).sort(filter.status === 'open' ? { dueAt: 1 } : { createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
  ]);
  const people = await User.find({ _id: { $in: [...new Set(rows.map((r) => String(r.assignee)).filter((id) => mongoose.isValidObjectId(id)))] } }, { firstName: 1, lastName: 1 }).lean();
  const names = new Map(people.map((u) => [String(u._id), fullName(u)]));
  return {
    total, page, limit,
    rows: rows.map((t) => ({
      ...t,
      reasonLabel: REASONS[t.reason] || t.reason,
      assigneeName: t.assignee ? names.get(String(t.assignee)) || '' : '',
      lastOutcome: t.calls?.length ? outcomeLabel.get(t.calls[t.calls.length - 1].outcome) : null,
    })),
  };
}

async function reassign(id, assigneeId) {
  if (!mongoose.isValidObjectId(id)) throw notFound();
  const people = await holders();
  if (!people.some((h) => h.id === String(assigneeId))) throw bad('هذا الموظف ليست عنده صلاحية متابعة العملاء');
  const task = await FollowupTask.findOneAndUpdate({ _id: id, status: 'open' }, { $set: { assignee: assigneeId } }, { new: true }).lean();
  if (!task) throw notFound();
  return task;
}

async function staffList() {
  return (await holders()).map(({ id, name, office }) => ({ id, name, office }));
}

// ---- Campaigns ------------------------------------------------------------------------------------

const MAX_CAMPAIGN = 5000;

// ids: the customers of a list on the analyses page (all of it, as the WhatsApp campaign reads it)
async function createCampaign(body = {}, user, { now = new Date() } = {}) {
  const title = cleanText(body.title, 120);
  const goal = cleanText(body.goal, 500);
  if (!title) throw bad('اكتب اسم الحملة');
  if (!goal) throw bad('اكتب هدف الاتصال');
  const dueDays = body.dueDays == null ? 3 : intIn(body.dueDays, 1, 30, 'مهلة المهمة بين 1 و30 يوماً');
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String).filter((id) => mongoose.isValidObjectId(id)))];
  if (!ids.length) throw bad('القائمة فارغة');
  if (ids.length > MAX_CAMPAIGN) throw bad(`الحد ${MAX_CAMPAIGN} عميل في الحملة الواحدة`);
  const dataset = await loadDataset();
  const byId = new Map(dataset.customers.map((c) => [c.id, c]));
  const people = await User.find({ _id: { $in: ids }, 'roles.isClient': true, isCanceled: { $ne: true } }, { firstName: 1, lastName: 1, customerId: 1, phone: 1, city: 1 }).lean();
  const settings = await getSettings();
  const campaign = await FollowupCampaign.create({ title, goal, points: cleanPoints(body.points), source: cleanText(body.source, 120), dueDays, createdBy: user?._id });
  let noPhone = 0;
  const cands = [];
  for (const u of people) {
    const id = String(u._id);
    if (!u.phone) { noPhone += 1; continue; }
    // A customer without orders yet (signed up, nothing sent) is not in the dataset's order history
    const c = byId.get(id) || { orders: [], loyalty: {}, city: null };
    cands.push({
      key: `campaign:${campaign._id}:${id}`, customerId: id, reason: 'campaign', campaign: campaign._id, goal, points: campaign.points, dueDays,
      why: `من حملة «${title}»`, name: fullName(u), customerCode: u.customerId || null, phone: String(u.phone), office: officeOf({ ...c, city: c.city ?? u.city }, settings.benghaziCities), madeBy: contactOf(c), facts: factsFor(c),
    });
  }
  const [existing, blocks, callers] = await Promise.all([
    existingFor(cands.map((c) => c.customerId)),
    FollowupBlock.find({ customer: { $in: cands.map((c) => c.customerId) } }, { customer: 1 }).lean(),
    holders(),
  ]);
  const { tasks, skipped } = plan(cands, { now, settings: { ...settings, scripts: {} }, existing, blocked: new Set(blocks.map((b) => String(b.customer))), holders: callers });
  const inserted = await insertTasks(tasks);
  return { campaign: campaign.toObject(), listed: people.length, created: inserted.length, holdout: inserted.filter((t) => t.holdout).length, skipped, noPhone };
}

async function listCampaigns({ now = new Date() } = {}) {
  const [campaigns, settings] = await Promise.all([FollowupCampaign.find().sort({ createdAt: -1 }).limit(100).lean(), getSettings()]);
  const tasks = await FollowupTask.find({ campaign: { $in: campaigns.map((c) => c._id) } }, { campaign: 1, customer: 1, reason: 1, holdout: 1, status: 1, createdAt: 1 }).lean();
  const ordersBy = ordersByCustomer(await loadDataset());
  return campaigns.map((c) => {
    const own = tasks.filter((t) => String(t.campaign) === String(c._id));
    return {
      ...c,
      tasks: own.filter((t) => !t.holdout).length,
      done: own.filter((t) => t.status === 'done').length,
      holdout: own.filter((t) => t.holdout).length,
      result: effect(own, ordersBy, { now, successDays: settings.successDays }).campaign || null,
    };
  });
}

// ---- The daily job: at the settings' hour (08:00 Libya time by default), checked every 15 minutes, one server at a time -------------

const MAX_DAILY_ATTEMPTS = 3;
const LOCK_TTL_MS = 30 * 60 * 1000;
const locks = () => mongoose.connection.db.collection('followuplocks');

async function takeLock(owner) {
  const now = new Date();
  try {
    await locks().updateOne({ _id: 'daily', $or: [{ until: { $lt: now } }, { until: { $exists: false } }] }, { $set: { until: new Date(now.getTime() + LOCK_TTL_MS), owner } }, { upsert: true });
    return true;
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
}
const releaseLock = (owner) => locks().updateOne({ _id: 'daily', owner }, { $set: { until: new Date(0) } });

async function dailyTick(now = new Date()) {
  const at = moment(now).tz(TZ);
  if (at.hour() < (await getSettings()).runHour) return null;
  const day = at.format('YYYY-MM-DD');
  if (await FollowupRun.exists({ day, dryRun: { $ne: true }, status: 'done' })) return null;
  if ((await FollowupRun.countDocuments({ day, dryRun: { $ne: true }, status: 'failed' })) >= MAX_DAILY_ATTEMPTS) return null;
  const owner = `${process.pid}:${Date.now()}`;
  if (!(await takeLock(owner))) return null;
  try {
    // Another server may have finished between the check above and the lock
    if (await FollowupRun.exists({ day, dryRun: { $ne: true }, status: 'done' })) return null;
    // A run still «running» while we hold the lock was cut off (a restart): closed as failed
    await FollowupRun.updateMany({ status: 'running', startedAt: { $lt: new Date(Date.now() - LOCK_TTL_MS) } }, { $set: { status: 'failed', finishedAt: new Date(), error: 'انقطع التشغيل (أُعيد تشغيل الخادم أثناءه)' } });
    return await runDaily({ now });
  } finally {
    await releaseLock(owner).catch(() => {});
  }
}

let timer = null;
function startDailyFollowups() {
  if (timer) return;
  const tick = () => dailyTick().then((r) => {
    if (r) console.log(`[followups] ${r.day}: ${JSON.stringify(r.created)} (comparison ${r.holdout})`);
  }).catch((error) => console.error('[followups] daily run failed:', error.message));
  timer = setInterval(tick, 15 * 60 * 1000);
  if (timer.unref) timer.unref();
  setTimeout(tick, 2 * 60 * 1000).unref?.();
}

module.exports = {
  getSettings, putSettings, runDaily, dailyTick, startDailyFollowups, mine, logCall, postpone,
  overview, listTasks, reassign, staffList, createCampaign, listCampaigns,
};
