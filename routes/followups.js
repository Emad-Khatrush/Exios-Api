// Customer follow-up calls (owner 2026-12-15): two permissions, off for staff until given.
// followups: the employee's own calls; followups_manage: every task, the results, campaigns, settings.
const express = require('express');
const followups = require('../controllers/followups');
const { protect } = require('../middleware/check-auth');
const { allow } = require('../middleware/permissions');

const router = express.Router();
const caller = allow(['followups', 'followups_manage']);
const manager = allow(['followups_manage']);

router.get('/followups/mine', protect, caller, followups.mine);
router.post('/followups/tasks/:id/calls', protect, caller, followups.logCall);
router.post('/followups/tasks/:id/postpone', protect, caller, followups.postpone);

router.get('/followups/overview', protect, manager, followups.overview);
router.get('/followups/tasks', protect, manager, followups.tasks);
router.put('/followups/tasks/:id/assignee', protect, manager, followups.reassign);
router.get('/followups/staff', protect, manager, followups.staff);
router.route('/followups/campaigns')
  .get(protect, manager, followups.campaigns)
  .post(protect, manager, followups.createCampaign);
router.route('/followups/settings')
  .get(protect, manager, followups.getSettings)
  .put(protect, manager, followups.putSettings);
router.post('/followups/run', protect, manager, followups.run);

module.exports = router;
