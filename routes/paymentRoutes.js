const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { createPaymentIntent, calculateCommission, createPremiumUpgradeIntent, createPremiumUpgradeCheckoutSession, confirmPremiumUpgradeFromCheckoutSession } = require('../controllers/paymentController');

const router = express.Router();

// Create payment intent with commission model
router.post('/create-payment-intent', requireAuth, createPaymentIntent);

// Calculate commission breakdown
router.post('/calculate-commission', calculateCommission);

// Create premium upgrade payment intent
router.post('/premium-upgrade-intent', requireAuth, createPremiumUpgradeIntent);

// Create premium upgrade Stripe Checkout session
router.post('/premium-upgrade-checkout-session', requireAuth, createPremiumUpgradeCheckoutSession);

// Confirm premium upgrade after redirect using session_id
router.get('/premium-upgrade-confirm', requireAuth, confirmPremiumUpgradeFromCheckoutSession);
router.post('/premium-upgrade-confirm', requireAuth, confirmPremiumUpgradeFromCheckoutSession);

module.exports = router;
