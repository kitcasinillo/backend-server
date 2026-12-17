const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { getRevenueStats, getCommissionReport, getPremiumSubscriptions } = require('../controllers/adminFinanceController');

const router = express.Router();

router.get('/revenue-stats', requireAdmin, getRevenueStats);
router.get('/commission-report', requireAdmin, getCommissionReport);
router.get('/premium-subscriptions', requireAdmin, getPremiumSubscriptions);

module.exports = router;
