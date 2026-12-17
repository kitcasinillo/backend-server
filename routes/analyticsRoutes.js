const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { collectAnalyticsEvent, getAnalyticsStats, resetAnalyticsTrackers } = require('../controllers/analyticsController');

const router = express.Router();

// Collector API endpoints (Express strips mount prefix, so paths are relative to mount point)
router.post('/v1/analytics/collect', collectAnalyticsEvent);
router.post('/analytics/collect', collectAnalyticsEvent);
router.post('/collect', collectAnalyticsEvent);

// Reset Trackers Endpoints (admin only)
router.post('/v1/analytics/reset', requireAdmin, resetAnalyticsTrackers);
router.post('/admin/analytics/reset', requireAdmin, resetAnalyticsTrackers);
router.post('/analytics/reset', requireAdmin, resetAnalyticsTrackers);
router.post('/reset', requireAdmin, resetAnalyticsTrackers);

// Admin Stats API endpoints (admin only)
router.get('/v1/analytics/stats', requireAdmin, getAnalyticsStats);
router.get('/admin/analytics/stats', requireAdmin, getAnalyticsStats);
router.get('/admin/reports/analytics', requireAdmin, getAnalyticsStats);
router.get('/reports/analytics', requireAdmin, getAnalyticsStats);
router.get('/analytics/stats', requireAdmin, getAnalyticsStats);
router.get('/analytics', requireAdmin, getAnalyticsStats);
router.get('/stats', requireAdmin, getAnalyticsStats);

module.exports = router;
