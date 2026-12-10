const express = require('express');
const { searchHealers, adminSearchHealers } = require('../controllers/searchController');
const { submitHealerVerification } = require('../controllers/adminUsersController');

const router = express.Router();

// Real healer search
router.post('/healers/search', searchHealers);

// Admin healer search for payouts and operations
router.get('/healers/admin-search', adminSearchHealers);

// Healer self-service verification submission
router.post('/healers/:id/submit-verification', submitHealerVerification);

module.exports = router;
