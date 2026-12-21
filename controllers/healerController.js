const { getStripe } = require('../config/stripe');
const { getHealerStripeAccount, createHealerStripeAccount } = require('../utils/stripeConnect');

const isOwnerOrAdmin = (req, targetId) => {
  if (!req.authUser) return false;
  if (req.authUser.claims?.admin === true || req.authUser.claims?.super_admin === true) return true;
  return String(req.authUser.uid) === String(targetId);
};

const sanitizeRedirectUrl = (candidate, fallback = 'https://ultrahealers.com/healer/dashboard') => {
  if (!candidate || typeof candidate !== 'string') return fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
    const host = parsed.hostname.toLowerCase();
    const envOrigins = String(process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((o) => {
        try { return new URL(o.trim()).hostname.toLowerCase(); } catch { return ''; }
      })
      .filter(Boolean);
    const isAllowed =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === 'ultrahealers.com' ||
      host.endsWith('.ultrahealers.com') ||
      host.endsWith('.vercel.app') ||
      envOrigins.includes(host);
    return isAllowed ? parsed.toString() : fallback;
  } catch {
    return fallback;
  }
};

// Get healer's Stripe Connect account status
const getStripeAccount = async (req, res) => {
  try {
    const { healerId } = req.params;
    if (!isOwnerOrAdmin(req, healerId)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: you can only access your own Stripe account.'
      });
    }
    const stripe = getStripe();
    
    if (!stripe) {
      return res.status(500).json({
        success: false,
        error: 'Stripe service not configured'
      });
    }

    const stripeAccountId = await getHealerStripeAccount(healerId);
    
    if (!stripeAccountId) {
      return res.json({
        success: true,
        hasAccount: false,
        accountId: null,
        accountStatus: null
      });
    }

    // Get account details from Stripe
    const account = await stripe.accounts.retrieve(stripeAccountId);
    
    res.json({
      success: true,
      hasAccount: true,
      accountId: stripeAccountId,
      accountStatus: account.charges_enabled ? 'active' : 'pending',
      accountDetails: {
        charges_enabled: account.charges_enabled,
        payouts_enabled: account.payouts_enabled,
        details_submitted: account.details_submitted,
        requirements: account.requirements
      }
    });

  } catch (error) {
    console.error('❌ Error getting healer Stripe account:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Create Stripe Connect account for healer
const createStripeAccount = async (req, res) => {
  try {
    const { healerId, healerEmail, healerName } = req.body;
    
    if (!healerId || !healerEmail) {
      return res.status(400).json({
        success: false,
        error: 'Healer ID and email are required'
      });
    }
    if (!isOwnerOrAdmin(req, healerId)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: you can only create a Stripe account for yourself.'
      });
    }

    const stripe = getStripe();
    if (!stripe) {
      return res.status(500).json({
        success: false,
        error: 'Stripe service not configured'
      });
    }

    // Check if account already exists
    const existingAccountId = await getHealerStripeAccount(healerId);
    if (existingAccountId) {
      return res.json({
        success: true,
        accountId: existingAccountId,
        message: 'Stripe account already exists'
      });
    }

    // Create new account
    const accountId = await createHealerStripeAccount(healerId, healerEmail, healerName);
    
    res.json({
      success: true,
      accountId,
      message: 'Stripe Connect account created successfully'
    });

  } catch (error) {
    console.error('❌ Error creating Stripe Connect account:', error);
    const msg = error?.message || 'Unknown error';
    const isStripeNotConnected = msg.toLowerCase().includes('connect') && msg.toLowerCase().includes('signed up');

    if (isStripeNotConnected) {
      return res.status(400).json({
        success: false,
        error: 'Stripe Connect is not enabled on your Stripe platform. Enable Connect in the Stripe dashboard (https://dashboard.stripe.com/connect) and use a secret key from that account.'
      });
    }

    res.status(500).json({
      success: false,
      error: msg
    });
  }
};

// Get Stripe Connect account link for onboarding
const getStripeAccountLink = async (req, res) => {
  try {
    const { healerId, returnUrl, refreshUrl } = req.body;
    
    if (!healerId) {
      return res.status(400).json({
        success: false,
        error: 'Healer ID is required'
      });
    }
    if (!isOwnerOrAdmin(req, healerId)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: you can only generate an onboarding link for your own account.'
      });
    }

    const stripe = getStripe();
    if (!stripe) {
      return res.status(500).json({
        success: false,
        error: 'Stripe service not configured'
      });
    }

    const stripeAccountId = await getHealerStripeAccount(healerId);
    
    if (!stripeAccountId) {
      return res.status(404).json({
        success: false,
        error: 'Stripe Connect account not found'
      });
    }

    // Create account link for onboarding (validate redirect URLs to prevent open redirects)
    const safeRefreshUrl = sanitizeRedirectUrl(refreshUrl);
    const safeReturnUrl = sanitizeRedirectUrl(returnUrl);
    const accountLink = await stripe.accountLinks.create({
      account: stripeAccountId,
      refresh_url: safeRefreshUrl,
      return_url: safeReturnUrl,
      type: 'account_onboarding',
    });

    res.json({
      success: true,
      accountLink: accountLink.url
    });

  } catch (error) {
    console.error('❌ Error creating account link:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

module.exports = {
  getStripeAccount,
  createStripeAccount,
  getStripeAccountLink
};
