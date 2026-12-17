const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { createBooking, sendChatMessage } = require('../controllers/bookingController');

const router = express.Router();

// Create booking (authenticated users only)
router.post('/create-booking', requireAuth, createBooking);

// Send chat message (authenticated users only)
router.post('/send-message', requireAuth, sendChatMessage);

module.exports = router;
