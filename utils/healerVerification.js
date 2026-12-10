const VALID_HEALER_VERIFICATION_STATUSES = [
  'unverified',
  'pending_review',
  'verified',
  'rejected',
];

/**
 * Resolves a healer's verification status with backward compatibility:
 * - Prefers explicit `healer_verification_status` when set.
 * - Falls back to legacy `verification_status` / `is_verified` / `verified` / `email_verified`
 *   so existing verified healers stay verified.
 */
const getHealerVerificationStatus = (data = {}) => {
  const explicit = String(data.healer_verification_status || '').toLowerCase().trim();
  if (VALID_HEALER_VERIFICATION_STATUSES.includes(explicit)) {
    return explicit;
  }

  const legacy = String(data.verification_status || '').toLowerCase().trim();
  if (legacy === 'verified') return 'verified';
  if (legacy === 'pending_review' || legacy === 'pending') return 'pending_review';
  if (legacy === 'rejected') return 'rejected';
  if (legacy === 'unverified') return 'unverified';

  if (typeof data.is_verified === 'boolean') return data.is_verified ? 'verified' : 'unverified';
  if (typeof data.verified === 'boolean') return data.verified ? 'verified' : 'unverified';
  if (data.email_verified === true) return 'verified';
  return 'unverified';
};

const isHealerProfileVerified = (data = {}) => getHealerVerificationStatus(data) === 'verified';

module.exports = {
  VALID_HEALER_VERIFICATION_STATUSES,
  getHealerVerificationStatus,
  isHealerProfileVerified,
};
