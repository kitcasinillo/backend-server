const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { 
  getStripeAccount, 
  createStripeAccount, 
  getStripeAccountLink 
} = require('../controllers/healerController');

const router = express.Router();

// Get healer's Stripe Connect account status
router.get('/stripe-account/:healerId', requireAuth, getStripeAccount);

// Create Stripe Connect account for healer
router.post('/create-stripe-account', requireAuth, createStripeAccount);

// Get Stripe Connect account link for onboarding
router.post('/stripe-account-link', requireAuth, getStripeAccountLink);

module.exports = router;
