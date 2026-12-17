const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { getHealerBalance, createPayout, listPayouts } = require('../controllers/payoutController');

const router = express.Router();

// Get connected account balance for healer
router.get('/balance/:healerId', requireAuth, getHealerBalance);

// Create a payout to healer's bank account
router.post('/create', requireAuth, createPayout);

// List recent payouts
router.get('/history/:healerId', requireAuth, listPayouts);

module.exports = router;