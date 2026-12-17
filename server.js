const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const dotenv = require('dotenv');
const path = require('path');

// Load environment variables
dotenv.config();
console.log('✅ Environment variables loaded');

// Import configurations
const { initializeFirebase } = require('./config/database');
const { initializeStripe } = require('./config/stripe');
const { initializeEmailTransporter } = require('./config/email');

// Import routes
const paymentRoutes = require('./routes/paymentRoutes');
const healerRoutes = require('./routes/healerRoutes');
const webhookRoutes = require('./routes/webhookRoutes');
const bookingRoutes = require('./routes/bookingRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const authRoutes = require('./routes/authRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const n8nRoutes = require('./routes/n8nRoutes');
const retreatRoutes = require('./routes/retreatRoutes');
const searchRoutes = require('./routes/searchRoutes');
const modalitiesRoutes = require('./routes/modalitiesRoutes');
const disputeRoutes = require('./routes/disputeRoutes');
const payoutRoutes = require('./routes/payoutRoutes');
const payoutSettingsRoutes = require('./routes/payoutSettingsRoutes');
const adminUserRoutes = require('./routes/adminUserRoutes');
const adminListingRoutes = require('./routes/adminListingRoutes');
const adminBookingRoutes = require('./routes/adminBookingRoutes');
const adminRetreatRoutes = require('./routes/adminRetreatRoutes');
const adminDashboardRoutes = require('./routes/adminDashboardRoutes');
const adminFinanceRoutes = require('./routes/adminFinanceRoutes');
const reportRoutes = require('./routes/reportRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const campaignRoutes = require('./routes/campaignRoutes');
const redFlagRoutes = require('./routes/redFlagRoutes');
const feedbackRoutes = require('./routes/feedbackRoutes');
const { initializeModalitiesIfEmpty } = require('./controllers/modalitiesController');
const { initializeCampaignScheduler } = require('./controllers/campaignController');

// Import commission config for logging
const COMMISSION_CONFIG = require('./config/commission');

// Import notification scheduler
const { initializeScheduler } = require('./controllers/notificationController');

// Import settings controller
const { initializeSettings } = require('./controllers/settingsController');

const app = express();
const PORT = process.env.PORT || 5001;

// Initialize services
initializeFirebase();
initializeStripe();
initializeEmailTransporter();

// Initialize settings (create defaults if not exist)
initializeSettings().catch(err => console.error('Failed to initialize settings:', err));

// Initialize modalities (seed defaults only if collection is empty)
initializeModalitiesIfEmpty().catch(err => console.error('Failed to initialize modalities:', err));

// Initialize notification scheduler
initializeScheduler();

// Stripe webhook MUST be defined before body parsers to preserve raw body
const { handleWebhook } = require('./controllers/webhookController');
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), handleWebhook);

// Middleware
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginEmbedderPolicy: false
}));
// Disable request logging by default; enable only if explicitly turned on
const ENABLE_HTTP_LOGS = process.env.ENABLE_HTTP_LOGS === 'true';
if (ENABLE_HTTP_LOGS) {
  app.use(morgan(process.env.MORGAN_FORMAT || 'combined'));
}
app.use(express.json({ limit: '10mb' }));
app.use(express.text({ limit: '10mb', type: ['text/plain', 'text/plain;charset=UTF-8', 'application/json'] }));
app.use(express.urlencoded({ extended: true }));

// CORS configuration
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',').map(origin => origin.trim()) || [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5175',
  'http://localhost:5176',
  'http://localhost:5178',
  'http://localhost:3000'
];

// Helper: detect localhost & LAN origins (allow across environments for local dev)
const isLocalhostOrigin = (o) => {
  return typeof o === 'string' && (
    o.startsWith('http://localhost:') ||
    o.startsWith('http://127.0.0.1:') ||
    o.startsWith('https://localhost:') ||
    o.startsWith('https://127.0.0.1:') ||
    /^https?:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$/.test(o)
  );
};

const isDeployedProduction =
  process.env.NODE_ENV === 'production' &&
  Boolean(
    process.env.KOYEB_APP_NAME ||
    process.env.KOYEB_SERVICE_NAME ||
    process.env.RENDER ||
    process.env.VERCEL ||
    process.env.ALLOW_LOCALHOST_CORS === 'false'
  );

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or server-to-server)
    if (!origin) {
      callback(null, true);
      return;
    }

    // Allow localhost/LAN origins for local development (blocked on deployed cloud production)
    if (!isDeployedProduction && isLocalhostOrigin(origin)) {
      callback(null, true);
      return;
    }

    // Check against configured allowed origins
    if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
};

app.use(cors(corsOptions));

// Explicitly enable CORS preflight using the same origin policy
app.options('*', cors(corsOptions));

// Health check
app.get('/health', (req, res) => {
  res.json({ 
    status: 'OK', 
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV 
  });
});

// Root route (avoid 404 for "/")
app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'UltraHealers API is running',
    health: '/health',
    docs: 'See README or /health for status'
  });
});

// Favicon (avoid noisy 404s)
app.get('/favicon.ico', (req, res) => {
  res.status(204).end();
});

// API Routes
app.use('/api', paymentRoutes);
app.use('/api/healer', healerRoutes);
app.use('/api', webhookRoutes);
app.use('/api', bookingRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api', n8nRoutes);
app.use('/api/payouts', payoutRoutes);
app.use('/api/payout-settings', payoutSettingsRoutes);
app.use('/api', retreatRoutes);
app.use('/api', authRoutes);
app.use('/api', searchRoutes);
app.use('/api', modalitiesRoutes);
app.use('/api', disputeRoutes);
app.use('/api', adminUserRoutes);
app.use('/api', adminListingRoutes);
app.use('/api', adminBookingRoutes);
app.use('/api/admin', adminRetreatRoutes);
app.use('/api/admin', adminDashboardRoutes);
app.use('/api/admin/finance', adminFinanceRoutes);
app.use('/api/admin', reportRoutes);
app.use('/api', campaignRoutes);
app.use('/api/moderation', redFlagRoutes);
app.use('/api/feedback', feedbackRoutes);
initializeCampaignScheduler();
const { collectAnalyticsEvent, getAnalyticsStats, resetAnalyticsTrackers } = require('./controllers/analyticsController');
const { requireAdmin } = require('./middleware/requireAdmin');

// Direct Analytics Collector Endpoints (Top-level matching for all URL path variants)
app.post('/api/v1/analytics/collect', collectAnalyticsEvent);
app.post('/api/analytics/collect', collectAnalyticsEvent);
app.post('/api/collect', collectAnalyticsEvent);
app.post('/v1/analytics/collect', collectAnalyticsEvent);
app.post('/analytics/collect', collectAnalyticsEvent);
app.post('/collect', collectAnalyticsEvent);

// Direct Analytics Reset Endpoints (admin only)
app.post('/api/v1/analytics/reset', requireAdmin, resetAnalyticsTrackers);
app.post('/api/admin/analytics/reset', requireAdmin, resetAnalyticsTrackers);
app.post('/api/analytics/reset', requireAdmin, resetAnalyticsTrackers);
app.post('/v1/analytics/reset', requireAdmin, resetAnalyticsTrackers);

// Direct Analytics Stats Endpoints (admin only)
app.get('/api/v1/analytics/stats', requireAdmin, getAnalyticsStats);
app.get('/api/admin/analytics/stats', requireAdmin, getAnalyticsStats);
app.get('/api/admin/reports/analytics', requireAdmin, getAnalyticsStats);
app.get('/api/analytics/stats', requireAdmin, getAnalyticsStats);
app.get('/v1/analytics/stats', requireAdmin, getAnalyticsStats);
app.get('/admin/analytics/stats', requireAdmin, getAnalyticsStats);
app.get('/admin/reports/analytics', requireAdmin, getAnalyticsStats);
app.get('/analytics/stats', requireAdmin, getAnalyticsStats);
app.get('/stats', requireAdmin, getAnalyticsStats);

app.use('/api', analyticsRoutes);
app.use('/', analyticsRoutes);

// Error handling middleware
app.use((error, req, res, next) => {
  if (error?.type === 'entity.too.large' || error?.status === 413) {
    return res.status(413).json({
      success: false,
      error: 'Payload too large. Please upload a smaller file.',
    });
  }
  console.error('Server error:', error);
  res.status(500).json({ 
    success: false, 
    error: 'Internal server error' 
  });
});

// 404 handler
app.use('*', (req, res) => {
  res.status(404).json({ 
    success: false, 
    error: 'Route not found' 
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Ultra Healers Server (MVC + Commission Model + Notifications) running on port ${PORT}`);
  console.log(`📧 Email service: ${process.env.EMAIL_USER ? 'Configured' : 'Not configured'}`);
  console.log(`💳 Stripe service: ${process.env.STRIPE_SECRET_KEY ? 'Configured' : 'Not configured'}`);
  console.log(`🌍 Environment: ${process.env.NODE_ENV}`);
  console.log(`💰 Commission Model: ${COMMISSION_CONFIG.HEALER_COMMISSION_PERCENT}% Healer + ${COMMISSION_CONFIG.SEEKER_FEE_PERCENT}% Seeker`);
  console.log(`⏰ Notification Service: Active (runs every 6 hours)`);
  
  // Additional configuration info
  if (!process.env.STRIPE_SECRET_KEY) {
    console.log('\n⚠️  STRIPE CONFIGURATION ISSUES:');
    console.log('   • STRIPE_SECRET_KEY is missing from .env file');
    console.log('   • Get your Stripe secret key from: https://dashboard.stripe.com/apikeys');
    console.log('   • Add it to your .env file: STRIPE_SECRET_KEY=sk_test_your_actual_key');
  } else if (process.env.STRIPE_SECRET_KEY === 'sk_test_your_stripe_secret_key_here') {
    console.log('\n⚠️  STRIPE CONFIGURATION ISSUES:');
    console.log('   • STRIPE_SECRET_KEY is still using placeholder value');
    console.log('   • Replace with your actual Stripe secret key');
  }

  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASSWORD) {
    console.log('\n⚠️  EMAIL CONFIGURATION ISSUES:');
    console.log('   • EMAIL_USER or EMAIL_PASSWORD is missing from .env file');
    console.log('   • Notification emails will not be sent without email configuration');
    console.log('   • Add to your .env file: EMAIL_USER=your_email@gmail.com, EMAIL_PASSWORD=your_app_password');
  }
});

module.exports = app; // Trigger nodemon reload after Platform Overview time range update