const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const { requireAuth } = require('../middleware/requireAuth');
const {
  createDispute,
  getDispute,
  listDisputes,
  addEvidence,
  respond,
  addMessage,
  resolveDispute,
  decide,
  notifyEmail,
  deleteDispute
} = require('../controllers/disputeController');

const router = express.Router();

// Create dispute (authenticated users)
router.post('/disputes', requireAuth, createDispute);

// List disputes (authenticated users/admins)
router.get('/disputes', requireAuth, listDisputes);

// Get single dispute (authenticated users/admins)
router.get('/disputes/:id', requireAuth, getDispute);

// Add evidence (authenticated users)
router.post('/disputes/:id/evidence', requireAuth, addEvidence);

// Healer respond (authenticated users)
router.post('/disputes/:id/respond', requireAuth, respond);

// Append message to dispute timeline (seeker, healer, or admin)
router.post('/disputes/:id/messages', requireAuth, addMessage);

// Mark dispute as resolved (seeker, healer, or admin)
router.post('/disputes/:id/resolve', requireAuth, resolveDispute);

// Moderator decision (admin only)
router.post('/disputes/:id/decision', requireAdmin, decide);

// Trigger email notification webhook (authenticated users/admins)
router.post('/disputes/:id/notify-email', requireAuth, notifyEmail);

// Delete dispute (admin only)
router.delete('/disputes/:id', requireAdmin, deleteDispute);

module.exports = router;