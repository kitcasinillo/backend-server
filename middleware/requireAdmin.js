const { doc, getDoc } = require('firebase/firestore');
const { initAdmin } = require('../config/firebaseAdmin');
const { getDatabase } = require('../config/database');

const SETTINGS_CACHE_TTL_MS = 60_000;
let cachedConfigAdminEmails = { emails: [], fetchedAt: 0 };

const getEnvAdminEmails = () =>
  String(process.env.ADMIN_EMAILS || process.env.VITE_ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

const getConfigAdminEmails = async () => {
  const now = Date.now();
  if (now - cachedConfigAdminEmails.fetchedAt < SETTINGS_CACHE_TTL_MS) {
    return cachedConfigAdminEmails.emails;
  }

  try {
    const db = getDatabase();
    if (!db) return [];
    const snap = await getDoc(doc(db, 'settings', 'app_config'));
    if (!snap.exists()) {
      cachedConfigAdminEmails = { emails: [], fetchedAt: now };
      return [];
    }
    const data = snap.data() || {};
    const emails = [
      data?.admin_bootstrap?.email,
      data?.welcome_emails?.admin_email,
    ]
      .filter((e) => typeof e === 'string' && e.trim())
      .map((e) => e.trim().toLowerCase());

    cachedConfigAdminEmails = { emails, fetchedAt: now };
    return emails;
  } catch (err) {
    console.warn('⚠️ Failed to read admin emails from settings/app_config:', err?.message || err);
    return cachedConfigAdminEmails.emails;
  }
};

const isAuthorizedAdmin = async (decoded) => {
  if (!decoded) return false;
  if (decoded.admin === true || decoded.super_admin === true) return true;

  const email = typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '';
  if (!email) return false;

  if (getEnvAdminEmails().includes(email)) return true;

  const configEmails = await getConfigAdminEmails();
  return configEmails.includes(email);
};

const requireAdmin = async (req, res, next) => {
  try {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const match = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
    const idToken = match ? match[1].trim() : '';

    if (!idToken) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Please sign in as an administrator.',
      });
    }

    let decoded;
    try {
      const adminApp = initAdmin();
      decoded = await adminApp.auth().verifyIdToken(idToken, true);
    } catch (verifyErr) {
      const code = verifyErr?.code || '';
      const isExpired = code === 'auth/id-token-expired';
      const isRevoked = code === 'auth/id-token-revoked';
      return res.status(401).json({
        success: false,
        code: code || 'auth/invalid-token',
        error: isExpired
          ? 'Session expired. Please sign in again.'
          : isRevoked
            ? 'Session has been revoked. Please sign in again.'
            : 'Invalid authentication token.',
      });
    }

    const authorized = await isAuthorizedAdmin(decoded);
    if (!authorized) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Administrator privileges are required.',
      });
    }

    req.adminUser = {
      uid: decoded.uid,
      email: decoded.email || null,
      claims: decoded,
    };
    return next();
  } catch (err) {
    console.error('❌ Admin authentication middleware error:', err);
    return res.status(500).json({
      success: false,
      error: 'Unable to verify administrator credentials.',
    });
  }
};

module.exports = {
  requireAdmin,
  isAuthorizedAdmin,
  getEnvAdminEmails,
};
