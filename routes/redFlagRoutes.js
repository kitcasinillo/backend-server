const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { requireAuth } = require('../middleware/requireAuth');
const {
  scanAndFlagMessage,
  listRedFlags,
  getRedFlagsSummary,
  updateRedFlag,
  deleteRedFlag,
} = require('../controllers/redFlagController');

const router = express.Router();

router.post('/red-flags/scan', requireAuth, scanAndFlagMessage);
router.get('/red-flags/summary', requireAdmin, getRedFlagsSummary);
router.get('/red-flags', requireAdmin, listRedFlags);
router.patch('/red-flags/:id', requireAdmin, updateRedFlag);
router.delete('/red-flags/:id', requireAdmin, deleteRedFlag);

module.exports = router;
