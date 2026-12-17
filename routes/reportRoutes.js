const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { 
  getUserReportData, 
  getRetreatReportData, 
  getFinancialReportData,
  getPlatformOverviewData,
  getDisputeReportData,
  getBookingReportData
} = require('../controllers/reportsController');
const { getAnalyticsStats } = require('../controllers/analyticsController');

const router = express.Router();

// Get user report data
router.get('/reports/users', requireAdmin, getUserReportData);

// Get retreat report data
router.get('/reports/retreats', requireAdmin, getRetreatReportData);

// Get financial report data
router.get('/reports/financial', requireAdmin, getFinancialReportData);

// Get platform overview data
router.get('/reports/overview', requireAdmin, getPlatformOverviewData);

// Get dispute report data
router.get('/reports/disputes', requireAdmin, getDisputeReportData);

// Get booking report data
router.get('/reports/bookings', requireAdmin, getBookingReportData);

// Get web analytics report data
router.get('/reports/analytics', requireAdmin, getAnalyticsStats);

module.exports = router;
