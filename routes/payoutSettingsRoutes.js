const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/requireAuth');
const { getPayoutSettings, savePayoutSettings } = require('../controllers/payoutSettingsController');

// Get payout settings for a healer (authenticated owner or admin)
router.get('/settings/:healerId', requireAuth, getPayoutSettings);

// Save/update payout settings (authenticated owner or admin)
router.post('/settings', requireAuth, express.json(), savePayoutSettings);

module.exports = router;