const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { requireAuth } = require('../middleware/requireAuth');
const { searchHealers, adminSearchHealers } = require('../controllers/searchController');
const { submitHealerVerification } = require('../controllers/adminUsersController');

const router = express.Router();

// Real healer search
router.post('/healers/search', searchHealers);

// Admin healer search for payouts and operations
router.get('/healers/admin-search', requireAdmin, adminSearchHealers);

// Healer self-service verification submission (authenticated owner only)
router.post('/healers/:id/submit-verification', requireAuth, submitHealerVerification);

module.exports = router;
