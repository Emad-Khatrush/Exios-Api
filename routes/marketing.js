const express = require('express');
const marketing = require('../controllers/marketing');
const { protect, isAdmin } = require('../middleware/check-auth');
const { allow, anyStaff } = require('../middleware/permissions');

const router  = express.Router();

router.route('/marketing/inactiveCustomers')
      .get(protect, allow(['marketing'], isAdmin), marketing.getInactiveCustomers);

// Notifications to customers' phones sent by hand (owner 2026-12-02)
const pushNotifications = require('../controllers/pushNotifications');
router.post('/marketing/push/preview', protect, allow(['marketing'], isAdmin), pushNotifications.preview);
router.route('/marketing/push')
      .get(protect, allow(['marketing'], isAdmin), pushNotifications.list)
      .post(protect, allow(['marketing'], isAdmin), pushNotifications.send);

module.exports = router;
