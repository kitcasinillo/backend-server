const { initAdmin } = require('../config/firebaseAdmin');

const requireAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const match = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
    const idToken = match ? match[1].trim() : '';

    if (!idToken) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required.',
      });
    }

    try {
      const adminApp = initAdmin();
      const decoded = await adminApp.auth().verifyIdToken(idToken, true);
      req.authUser = {
        uid: decoded.uid,
        email: decoded.email || null,
        claims: decoded,
      };
      return next();
    } catch (verifyErr) {
      const code = verifyErr?.code || 'auth/invalid-token';
      return res.status(401).json({
        success: false,
        code,
        error: code === 'auth/id-token-expired'
          ? 'Session expired. Please sign in again.'
          : 'Invalid or revoked authentication token.',
      });
    }
  } catch (err) {
    console.error('❌ Auth middleware error:', err);
    return res.status(500).json({
      success: false,
      error: 'Unable to verify authentication.',
    });
  }
};

module.exports = { requireAuth };
