const express = require('express');
const multer = require('multer');
const imports = require('../controllers/shipmentImports');
const { protect } = require('../middleware/check-auth');
const { allow } = require('../middleware/permissions');

// Smart shipment import (owner 2026-12-01): its own permission, off for staff until the owner ticks it
const router = express.Router();
const guard = [protect, allow(['shipment_import'])];
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.route('/shipment-imports')
  .get(...guard, imports.list)
  .post(...guard, imports.create);

router.route('/import-mappings')
  .get(...guard, imports.listMappings)
  .post(...guard, imports.saveMapping);

router.route('/shipment-imports/:id')
  .get(...guard, imports.get)
  .put(...guard, imports.patch)
  .delete(...guard, imports.remove);

router.route('/shipment-imports/:id/files')
  .post(...guard, upload.array('files'), imports.uploadFiles)
  .delete(...guard, imports.deleteFile);

router.post('/shipment-imports/:id/create', ...guard, imports.startCreate);
router.post('/shipment-imports/:id/send', ...guard, imports.startSend);
router.put('/shipment-imports/:id/messages/:messageId', ...guard, imports.patchMessage);

module.exports = router;
