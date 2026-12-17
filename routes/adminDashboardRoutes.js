const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { getDashboardStats } = require('../controllers/adminDashboardController');

const router = express.Router();

router.get('/dashboard-stats', requireAdmin, getDashboardStats);

module.exports = router;
