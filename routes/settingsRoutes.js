const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  getSettings,
  updateSettings,
  getHealerListingLimit,
  resetSettings
} = require('../controllers/settingsController');

/**
 * GET /api/settings
 * Get all application settings
 */
router.get('/', getSettings);

/**
 * PUT /api/settings
 * Update application settings (admin only)
 */
router.put('/', requireAdmin, updateSettings);

/**
 * GET /api/settings/healer/:healerId/listing-limit
 * Get listing limit for a specific healer
 */
router.get('/healer/:healerId/listing-limit', getHealerListingLimit);

/**
 * POST /api/settings/reset
 * Reset settings to defaults (admin only)
 */
router.post('/reset', requireAdmin, resetSettings);

module.exports = router;

