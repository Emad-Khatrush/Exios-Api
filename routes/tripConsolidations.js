const express = require('express');
const consolidations = require('../controllers/tripConsolidations');
const { protect, allowAdminsAndEmployee } = require('../middleware/check-auth');
const { allow } = require('../middleware/permissions');

// Trips shipped under one bill of lading: the same permission as editing a trip
const router = express.Router();
const guard = [protect, allow(['inventory'], allowAdminsAndEmployee)];

router.route('/trip-consolidations')
  .get(...guard, consolidations.list)
  .post(...guard, consolidations.create);

// Must come before /trip-consolidations/:id
router.get('/trip-consolidations/suggest', ...guard, consolidations.suggest);

router.route('/trip-consolidations/:id')
  .get(...guard, consolidations.get)
  .put(...guard, consolidations.update)
  .delete(...guard, consolidations.remove);

router.post('/trip-consolidations/:id/arrival', ...guard, consolidations.arrival);

module.exports = router;
