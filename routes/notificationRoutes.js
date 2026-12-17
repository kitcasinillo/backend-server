const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { requireAuth } = require('../middleware/requireAuth');
const { 
  getSchedulerStatus, 
  triggerUnreadMessageNotifications, 
  testUserNotifications, 
  controlScheduler,
  debugBookingMessages,
  sendN8nEvent,
  testWelcomeEmail,
  testAdminNotification
} = require('../controllers/notificationController');

const router = express.Router();

// Admin-only scheduler, debug & test routes
router.get('/scheduler-status', requireAdmin, getSchedulerStatus);
router.post('/trigger-notifications', requireAdmin, triggerUnreadMessageNotifications);
router.post('/test-user-notifications', requireAdmin, testUserNotifications);
router.post('/control-scheduler', requireAdmin, controlScheduler);
router.post('/debug-booking-messages', requireAdmin, debugBookingMessages);
router.post('/test-welcome-email', requireAdmin, testWelcomeEmail);
router.post('/test-admin-notification', requireAdmin, testAdminNotification);

// Send generic event to n8n (authenticated users only)
router.post('/n8n-event', requireAuth, sendN8nEvent);

module.exports = router;
