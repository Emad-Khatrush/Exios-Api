// Customer follow-up calls (owner 2026-12-15): the employee's tasks and calls, the manager's page,
// campaigns and settings. See accounting/services/followups.
const followups = require('../accounting/services/followups');
const { hasFullAccess, permissionsOf } = require('../middleware/permissions');

// A manager acts on any task; an employee only on their own
const canManage = async (user) => (await hasFullAccess(user)) || !!permissionsOf(user)?.includes('followups_manage');

const handle = (fn) => async (req, res, next) => {
  try {
    res.status(200).json(await fn(req));
  } catch (error) {
    next(error);
  }
};

module.exports.mine = handle((req) => followups.mine(req.user));
module.exports.logCall = handle(async (req) => followups.logCall(req.params.id, req.user, req.body || {}, { manager: await canManage(req.user) }));
module.exports.postpone = handle(async (req) => followups.postpone(req.params.id, req.user, req.body || {}, { manager: await canManage(req.user) }));
module.exports.overview = handle(() => followups.overview());
module.exports.tasks = handle((req) => followups.listTasks(req.query || {}));
module.exports.reassign = handle((req) => followups.reassign(req.params.id, req.body?.assignee));
module.exports.staff = handle(() => followups.staffList());
module.exports.campaigns = handle(() => followups.listCampaigns());
module.exports.createCampaign = handle((req) => followups.createCampaign(req.body || {}, req.user));
module.exports.getSettings = handle(() => followups.getSettings());
module.exports.putSettings = handle((req) => followups.putSettings(req.body || {}, { userId: req.user?._id }));
// «تشغيل الآن»: a dry run shows what today's run would make without making it
module.exports.run = handle((req) => followups.runDaily({ dryRun: req.body?.dryRun !== false, by: req.user?._id }));
