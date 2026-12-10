const { collection, deleteDoc, doc, getDoc, getDocs, limit, query, updateDoc, where } = require('firebase/firestore');
const { getDatabase } = require('../config/database');
const { getEmailTransporter } = require('../config/email');
const { getProfileRoles, queryProfilesByRole } = require('../utils/profileRoles');
const {
  VALID_HEALER_VERIFICATION_STATUSES,
  getHealerVerificationStatus,
  isHealerProfileVerified,
} = require('../utils/healerVerification');

const PROFILES_COLLECTION = 'profiles';
const BOOKINGS_COLLECTION = 'bookings';
const LISTINGS_COLLECTION = 'listings';
const RETREAT_LISTINGS_COLLECTION = 'retreat_listings';

const isActiveListingStatus = (status) => {
  const normalized = String(status || '').toLowerCase().trim();
  return ['active', 'approved', 'published', 'live'].includes(normalized);
};

const syncHealerContentStatus = async (db, healerId, { shouldDisable, reason, updatedAt }) => {
  const result = { affectedListings: 0, affectedRetreats: 0 };

  const processCollection = async (collectionName, counterKey) => {
    const snap = await getDocs(query(collection(db, collectionName), where('healerId', '==', healerId)));
    const updates = [];

    for (const itemDoc of snap.docs) {
      const data = itemDoc.data() || {};
      if (shouldDisable) {
        if (isActiveListingStatus(data.status)) {
          updates.push(
            updateDoc(itemDoc.ref, {
              previous_status: data.status || 'active',
              status: 'inactive',
              disabled_by_account_status: true,
              disabled_reason: reason || null,
              updated_at: updatedAt,
              updatedAt: updatedAt,
            })
          );
        }
      } else if (data.disabled_by_account_status === true) {
        updates.push(
          updateDoc(itemDoc.ref, {
            status: data.previous_status || 'active',
            previous_status: null,
            disabled_by_account_status: false,
            disabled_reason: null,
            updated_at: updatedAt,
            updatedAt: updatedAt,
          })
        );
      }
    }

    if (updates.length > 0) {
      await Promise.all(updates);
      result[counterKey] = updates.length;
    }
  };

  await Promise.all([
    processCollection(LISTINGS_COLLECTION, 'affectedListings'),
    processCollection(RETREAT_LISTINGS_COLLECTION, 'affectedRetreats'),
  ]);

  return result;
};

const toIsoOrNull = (value) => {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value?.toDate === 'function') return value.toDate().toISOString();
  if (typeof value?.seconds === 'number') return new Date(value.seconds * 1000).toISOString();
  return null;
};

const toNumber = (value, fallback = 0) => {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
};

const fullNameFromProfile = (data = {}, fallback = 'Unknown User') => {
  const fullName = `${data.first_name || ''} ${data.last_name || ''}`.trim();
  return fullName || data.display_name || data.name || fallback;
};

const seekerNameFromProfile = (data = {}, authDisplayName = null, fallback = 'Seeker') => {
  const cleanAuthName = typeof authDisplayName === 'string' ? authDisplayName.trim() : '';
  if (cleanAuthName) return cleanAuthName;
  const seekerDisplayName = typeof data.seeker_display_name === 'string' ? data.seeker_display_name.trim() : '';
  if (seekerDisplayName) return seekerDisplayName;
  const displayName = typeof data.display_name === 'string' ? data.display_name.trim() : '';
  if (displayName) return displayName;
  return fullNameFromProfile(data, fallback);
};

const getAuthDisplayNamesByUids = async (uids = []) => {
  const nameMap = new Map();
  const uniqueUids = Array.from(new Set(uids.filter((u) => typeof u === 'string' && u.trim())));
  if (uniqueUids.length === 0) return nameMap;

  try {
    const { initAdmin } = require('../config/firebaseAdmin');
    const adminApp = initAdmin();
    const auth = adminApp.auth();

    // Firebase Admin auth.getUsers() accepts up to 100 identifiers per call
    for (let i = 0; i < uniqueUids.length; i += 100) {
      const batch = uniqueUids.slice(i, i + 100).map((uid) => ({ uid }));
      const result = await auth.getUsers(batch);
      for (const userRecord of result.users || []) {
        if (userRecord?.uid && userRecord?.displayName) {
          nameMap.set(userRecord.uid, userRecord.displayName);
        }
      }
    }
  } catch (err) {
    console.warn('⚠️ Could not fetch Firebase Auth display names for seekers:', err?.message || err);
  }

  return nameMap;
};

const userStatusFromProfile = (data = {}, role = null) => {
  if (role === 'healer' || role === 'seeker') {
    const roleStatus = data[`${role}_status`];
    const roleDeleted = data[`${role}_deleted`];
    const roleSuspended = data[`${role}_suspended`];
    const hasRoleScopedState =
      roleStatus !== undefined || roleDeleted !== undefined || roleSuspended !== undefined;

    if (hasRoleScopedState) {
      const explicitRole = String(roleStatus || '').toLowerCase();
      if (explicitRole === 'deleted' || roleDeleted === true) return 'Deleted';
      if (explicitRole === 'suspended' || explicitRole === 'blocked' || explicitRole === 'inactive' || roleSuspended === true) return 'Suspended';
      if (explicitRole === 'pending') return 'Pending';
      return 'Active';
    }
  }

  const explicit = String(data.status || data.account_status || '').toLowerCase();
  if (explicit === 'deleted' || data.is_deleted === true || data.deleted === true) return 'Deleted';
  if (explicit === 'suspended' || explicit === 'blocked' || explicit === 'inactive') return 'Suspended';
  if (explicit === 'pending') return 'Pending';
  if (data.is_suspended === true || data.suspended === true || data.disabled === true || data.is_disabled === true) return 'Suspended';
  return 'Active';
};

const isProfileVerified = (data = {}) => {
  const status = String(data.verification_status || '').toLowerCase().trim();
  if (status === 'verified') return true;
  if (status === 'unverified' || status === 'rejected' || status === 'pending') return false;
  if (typeof data.is_verified === 'boolean') return data.is_verified;
  if (typeof data.verified === 'boolean') return data.verified;
  return Boolean(data.email_verified);
};

const mapHealerListItem = (profileDoc) => {
  const d = profileDoc.data() || {};
  const subscription = d.subscription_type === 'premium' || d.is_premium === true ? 'Premium' : 'Free';
  const verificationStatus = getHealerVerificationStatus(d);

  return {
    id: profileDoc.id,
    name: fullNameFromProfile(d, 'Healer'),
    email: d.email || d.contact_email || '',
    subscription,
    status: userStatusFromProfile(d, 'healer'),
    verified: verificationStatus === 'verified',
    verificationStatus,
    verificationSubmittedAt: toIsoOrNull(d.healer_verification_submitted_at || d.verification_submitted_at),
    verificationReason: d.healer_verification_reason || d.verification_reason || null,
    totalEarned: toNumber(d.total_earned || d.earnings_total || d.totalEarnings || d.total_income, 0),
    joinedDate: toIsoOrNull(d.created_at || d.createdAt || d.joined_at) || null,
    avatarUrl: d.profile_picture || d.avatar_url || d.photo_url || '',
    location: d.location || d.city || d.address || '',
    rating: toNumber(d.rating, 0),
    reviewCount: toNumber(d.review_count || d.reviews_count || d.total_reviews, 0),
  };
};

const mapSeekerListItem = (profileDoc, authDisplayName = null) => {
  const d = profileDoc.data() || {};

  return {
    id: profileDoc.id,
    name: seekerNameFromProfile(d, authDisplayName, 'Seeker'),
    email: d.email || d.contact_email || '',
    status: userStatusFromProfile(d, 'seeker'),
    verified: isProfileVerified(d),
    totalSpent: toNumber(d.total_spent || d.lifetime_spend || d.totalSpent, 0),
    joinedDate: toIsoOrNull(d.created_at || d.createdAt || d.joined_at) || null,
    avatarUrl: d.profile_picture || d.avatar_url || d.photo_url || '',
    location: d.location || d.city || d.address || '',
  };
};

const buildBookingSummary = (bookingDoc) => {
  const d = bookingDoc.data() || {};
  return {
    id: bookingDoc.id,
    listingId: d.listingId || null,
    title: d.title || d.listingTitle || d.serviceName || d.sessionType || 'Booking',
    status: d.status?.state || d.status || 'unknown',
    amount: toNumber(d.amount || d.totalAmount || d.price || d.paymentAmount, 0),
    currency: d.currency || 'USD',
    sessionDate: toIsoOrNull(d.sessionDate || d.session_date || d.date),
    createdAt: toIsoOrNull(d.created_at || d.createdAt),
    healerId: d.healerId || null,
    healerName: d.healerName || null,
    seekerId: d.seekerId || null,
    seekerName: d.seekerName || null,
  };
};

const listProfilesByRole = async (role) => {
  const db = getDatabase();
  if (!db) throw new Error('Database not initialized');

  return queryProfilesByRole(db, role, 250);
};

const matchesSearch = (item, search) => {
  if (!search) return true;
  const haystack = [item.id, item.name, item.email, item.location, item.stripeAccountId]
    .filter(Boolean)
    .map((value) => String(value).toLowerCase());
  return haystack.some((value) => value.includes(search));
};

const listHealers = async (req, res) => {
  try {
    const docs = await listProfilesByRole('healer');
    const search = String(req.query.q || '').toLowerCase().trim();
    const requestedStatus = String(req.query.status || '').trim();
    const requestedSubscription = String(req.query.subscription || '').trim();
    const requestedVerificationStatus = String(req.query.verificationStatus || '').toLowerCase().trim();
    const startDate = req.query.startDate;
    const endDate = req.query.endDate;

    let startIso = null;
    let endIso = null;
    if (startDate) {
      const start = new Date(startDate);
      start.setUTCHours(0, 0, 0, 0);
      startIso = start.toISOString();
    }
    if (endDate) {
      const end = new Date(endDate);
      end.setUTCHours(23, 59, 59, 999);
      endIso = end.toISOString();
    }

    const allHealers = docs.map(mapHealerListItem);

    const inRange = allHealers.filter(item => {
      if (!startIso && !endIso) return true;
      if (!item.joinedDate) return false;
      const joined = item.joinedDate;
      return (!startIso || joined >= startIso) && (!endIso || joined <= endIso);
    });
    const newSignupsInRange = inRange.length;

    const results = inRange
      .filter((item) => matchesSearch(item, search))
      .filter((item) => !requestedStatus || item.status === requestedStatus)
      .filter((item) => !requestedSubscription || item.subscription === requestedSubscription)
      .filter((item) => !requestedVerificationStatus || requestedVerificationStatus === 'all' || item.verificationStatus === requestedVerificationStatus)
      .sort((a, b) => a.name.localeCompare(b.name));

    const totalCountInRange = results.length;

    return res.json({
      success: true,
      results,
      totalCountInRange,
      newSignupsInRange,
      filters: {
        q: req.query.q || '',
        status: requestedStatus || '',
        subscription: requestedSubscription || '',
        startDate: startDate || '',
        endDate: endDate || '',
      },
    });
  } catch (error) {
    console.error('❌ Error listing healers for admin:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const listSeekers = async (req, res) => {
  try {
    const docs = await listProfilesByRole('seeker');
    const search = String(req.query.q || '').toLowerCase().trim();
    const requestedStatus = String(req.query.status || '').trim();
    const startDate = req.query.startDate;
    const endDate = req.query.endDate;

    let startIso = null;
    let endIso = null;
    if (startDate) {
      const start = new Date(startDate);
      start.setUTCHours(0, 0, 0, 0);
      startIso = start.toISOString();
    }
    if (endDate) {
      const end = new Date(endDate);
      end.setUTCHours(23, 59, 59, 999);
      endIso = end.toISOString();
    }

    const authNameMap = await getAuthDisplayNamesByUids(docs.map((d) => d.id));
    const allSeekers = docs.map((d) => mapSeekerListItem(d, authNameMap.get(d.id) || null));

    const inRange = allSeekers.filter(item => {
      if (!startIso && !endIso) return true;
      if (!item.joinedDate) return false;
      const joined = item.joinedDate;
      return (!startIso || joined >= startIso) && (!endIso || joined <= endIso);
    });
    const newSignupsInRange = inRange.length;

    const results = inRange
      .filter((item) => matchesSearch(item, search))
      .filter((item) => !requestedStatus || item.status === requestedStatus)
      .sort((a, b) => a.name.localeCompare(b.name));

    const totalCountInRange = results.length;

    return res.json({
      success: true,
      results,
      totalCountInRange,
      newSignupsInRange,
      filters: {
        q: req.query.q || '',
        status: requestedStatus || '',
        startDate: startDate || '',
        endDate: endDate || '',
      },
    });
  } catch (error) {
    console.error('❌ Error listing seekers for admin:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const getHealerDetail = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const profileSnap = await getDoc(doc(db, PROFILES_COLLECTION, id));
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Healer not found' });
    }

    const profile = profileSnap.data() || {};
    
    // Fetch all bookings to calculate real total earned (more accurate than profile fields)
    const allBookingsSnap = await getDocs(query(collection(db, BOOKINGS_COLLECTION), where('healerId', '==', id)));
    const totalEarnedFromBookings = allBookingsSnap.docs.reduce((sum, doc) => {
      const d = doc.data();
      return sum + toNumber(d.amount || d.totalAmount || d.price || d.paymentAmount, 0);
    }, 0);

    const bookingSnap = await getDocs(query(collection(db, BOOKINGS_COLLECTION), where('healerId', '==', id), limit(100)));
    const bookings = bookingSnap.docs.map(buildBookingSummary).sort((a, b) => String(b.sessionDate || b.createdAt || '').localeCompare(String(a.sessionDate || a.createdAt || '')));

    const verificationStatus = getHealerVerificationStatus(profile);
    const result = {
      id,
      role: 'healer',
      name: fullNameFromProfile(profile, 'Healer'),
      email: profile.email || profile.contact_email || '',
      status: userStatusFromProfile(profile, 'healer'),
      verified: verificationStatus === 'verified',
      verificationStatus,
      verificationSubmittedAt: toIsoOrNull(profile.healer_verification_submitted_at || profile.verification_submitted_at),
      verifiedAt: toIsoOrNull(profile.healer_verified_at || profile.verified_at),
      verificationReason: profile.healer_verification_reason || profile.verification_reason || null,
      subscription: profile.subscription_type === 'premium' || profile.is_premium === true ? 'Premium' : 'Free',
      totalEarned: totalEarnedFromBookings || toNumber(profile.total_earned || profile.earnings_total || profile.totalEarnings || profile.total_income, 0),
      pendingPayout: toNumber(profile.pending_payout || profile.pendingPayout || profile.pending_balance, 0),
      avatarUrl: profile.profile_picture || profile.avatar_url || profile.photo_url || '',
      location: profile.location || profile.city || profile.address || '',
      joinedDate: toIsoOrNull(profile.created_at || profile.createdAt || profile.joined_at),
      bio: profile.bio || profile.short_bio || profile.about || '',
      modalities: Array.isArray(profile.modalities) ? profile.modalities : [],
      rating: toNumber(profile.rating, 0),
      reviewCount: toNumber(profile.review_count || profile.reviews_count || profile.total_reviews, 0),
      languages: Array.isArray(profile.languages) ? profile.languages : [],
      credentials: Array.isArray(profile.credentials) ? profile.credentials : [],
      licenses: Array.isArray(profile.licenses) ? profile.licenses : [],
      education: Array.isArray(profile.education) ? profile.education : [],
      experience: profile.experience && typeof profile.experience === 'object' ? profile.experience : null,
      stripeAccountId: profile.stripe_account_id || '',
      stripeStatus: profile.stripe_connect_status === 'active' ? 'Active' : (profile.stripe_account_id ? 'Connected' : 'Not Connected'),
      rawProfile: profile,
      recentBookings: bookings,
    };

    return res.json({ success: true, data: result });
  } catch (error) {
    console.error('❌ Error getting healer detail for admin:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const getSeekerDetail = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const profileSnap = await getDoc(doc(db, PROFILES_COLLECTION, id));
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Seeker not found' });
    }

    const profile = profileSnap.data() || {};
    const authNameMap = await getAuthDisplayNamesByUids([id]);
    const bookingSnap = await getDocs(query(collection(db, BOOKINGS_COLLECTION), where('seekerId', '==', id), limit(20)));
    const bookings = bookingSnap.docs.map(buildBookingSummary).sort((a, b) => String(b.sessionDate || b.createdAt || '').localeCompare(String(a.sessionDate || a.createdAt || '')));

    const totalSpentFromBookings = bookings.reduce((sum, booking) => sum + toNumber(booking.amount, 0), 0);

    const result = {
      id,
      role: 'seeker',
      name: seekerNameFromProfile(profile, authNameMap.get(id) || null, 'Seeker'),
      email: profile.email || profile.contact_email || '',
      status: userStatusFromProfile(profile, 'seeker'),
      verified: isProfileVerified(profile),
      totalSpent: toNumber(profile.total_spent || profile.lifetime_spend || profile.totalSpent, totalSpentFromBookings),
      sessionsBooked: bookings.length,
      retreatsAttended: toNumber(profile.retreats_attended || profile.retreatsAttended, 0),
      avatarUrl: profile.profile_picture || profile.avatar_url || profile.photo_url || '',
      location: profile.location || profile.city || profile.address || '',
      joinedDate: toIsoOrNull(profile.created_at || profile.createdAt || profile.joined_at),
      bio: profile.bio || profile.about || '',
      rawProfile: profile,
      recentBookings: bookings,
    };

    return res.json({ success: true, data: result });
  } catch (error) {
    console.error('❌ Error getting seeker detail for admin:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const updateUserSuspension = (targetRole) => async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const { suspended, reason = null } = req.body || {};

    if (typeof suspended !== 'boolean') {
      return res.status(400).json({ success: false, error: 'suspended boolean is required' });
    }

    const profileRef = doc(db, PROFILES_COLLECTION, id);
    const profileSnap = await getDoc(profileRef);
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const previous = profileSnap.data() || {};
    const previousStatus = userStatusFromProfile(previous, targetRole);
    const isRoleDeleted = previous[`${targetRole}_deleted`] === true || String(previous[`${targetRole}_status`] || '').toLowerCase() === 'deleted';
    const nextStatus = isRoleDeleted ? 'deleted' : (suspended ? 'suspended' : 'active');
    const updatedAt = new Date().toISOString();

    await updateDoc(profileRef, {
      [`${targetRole}_status`]: nextStatus,
      [`${targetRole}_suspended`]: suspended,
      [`${targetRole}_suspension_reason`]: suspended ? reason : null,
      [`${targetRole}_suspended_at`]: suspended ? updatedAt : null,
      [`${targetRole}_unsuspended_at`]: suspended ? null : updatedAt,
      // Clear legacy global restriction flags so suspending one role never affects the other role
      status: 'active',
      account_status: 'active',
      suspended: false,
      is_suspended: false,
      deleted: false,
      is_deleted: false,
      updated_at: updatedAt,
    });

    const contentSync = targetRole === 'healer'
      ? await syncHealerContentStatus(db, id, {
          shouldDisable: suspended || isRoleDeleted,
          reason: suspended ? 'healer_suspended' : null,
          updatedAt,
        })
      : { affectedListings: 0, affectedRetreats: 0 };

    return res.json({
      success: true,
      data: {
        id,
        role: targetRole,
        previousStatus,
        status: isRoleDeleted ? 'Deleted' : (suspended ? 'Suspended' : 'Active'),
        suspended,
        reason: suspended ? reason : null,
        updatedAt,
        ...contentSync,
      },
    });
  } catch (error) {
    console.error('❌ Error updating admin user suspension:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const updateUserSoftDelete = (targetRole) => async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const { deleted, reason = null } = req.body || {};

    if (typeof deleted !== 'boolean') {
      return res.status(400).json({ success: false, error: 'deleted boolean is required' });
    }

    const profileRef = doc(db, PROFILES_COLLECTION, id);
    const profileSnap = await getDoc(profileRef);
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const previous = profileSnap.data() || {};
    const previousStatus = userStatusFromProfile(previous, targetRole);
    const wasRoleSuspended = previous[`${targetRole}_suspended`] === true;
    const restoredStatus = wasRoleSuspended ? 'suspended' : 'active';
    const nextStatus = deleted ? 'deleted' : restoredStatus;
    const updatedAt = new Date().toISOString();

    await updateDoc(profileRef, {
      [`${targetRole}_status`]: nextStatus,
      [`${targetRole}_deleted`]: deleted,
      [`${targetRole}_deletion_reason`]: deleted ? reason : null,
      [`${targetRole}_deleted_at`]: deleted ? updatedAt : null,
      [`${targetRole}_restored_at`]: deleted ? null : updatedAt,
      // Clear legacy global restriction flags so deleting one role never affects the other role
      status: 'active',
      account_status: 'active',
      suspended: false,
      is_suspended: false,
      deleted: false,
      is_deleted: false,
      updated_at: updatedAt,
    });

    const contentSync = targetRole === 'healer'
      ? await syncHealerContentStatus(db, id, {
          shouldDisable: deleted || wasRoleSuspended,
          reason: deleted ? 'healer_deleted' : (wasRoleSuspended ? 'healer_suspended' : null),
          updatedAt,
        })
      : { affectedListings: 0, affectedRetreats: 0 };

    return res.json({
      success: true,
      data: {
        id,
        role: targetRole,
        previousStatus,
        status: deleted ? 'Deleted' : (wasRoleSuspended ? 'Suspended' : 'Active'),
        deleted,
        reason: deleted ? reason : null,
        updatedAt,
        ...contentSync,
      },
    });
  } catch (error) {
    console.error('❌ Error updating admin user soft delete:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const permanentDeleteUser = (targetRole) => async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const profileRef = doc(db, PROFILES_COLLECTION, id);
    const profileSnap = await getDoc(profileRef);
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const profileData = profileSnap.data() || {};
    const currentStatus = userStatusFromProfile(profileData, targetRole);
    if (currentStatus !== 'Deleted') {
      return res.status(400).json({
        success: false,
        error: 'Account must be soft-deleted before it can be permanently deleted.',
      });
    }

    const existingRoles = getProfileRoles(profileData);
    const remainingRoles = existingRoles.filter((r) => r !== targetRole);
    const deletedAt = new Date().toISOString();

    let deletedListings = 0;
    let deletedRetreats = 0;

    // Delete listings & retreats when deleting a healer role, or when deleting the entire account
    if (targetRole === 'healer' || remainingRoles.length === 0) {
      const [listingsSnap, retreatsSnap] = await Promise.all([
        getDocs(query(collection(db, LISTINGS_COLLECTION), where('healerId', '==', id))),
        getDocs(query(collection(db, RETREAT_LISTINGS_COLLECTION), where('healerId', '==', id))),
      ]);

      await Promise.all([
        ...listingsSnap.docs.map((itemDoc) => deleteDoc(itemDoc.ref)),
        ...retreatsSnap.docs.map((itemDoc) => deleteDoc(itemDoc.ref)),
      ]);

      deletedListings = listingsSnap.size;
      deletedRetreats = retreatsSnap.size;
    }

    // If another role remains (dual-role user), remove only targetRole and preserve the account for the remaining role
    if (remainingRoles.length > 0) {
      const nextPrimaryRole = remainingRoles[0];
      await updateDoc(profileRef, {
        roles: remainingRoles,
        role: nextPrimaryRole,
        type: nextPrimaryRole,
        [`${targetRole}_status`]: null,
        [`${targetRole}_suspended`]: false,
        [`${targetRole}_suspension_reason`]: null,
        [`${targetRole}_suspended_at`]: null,
        [`${targetRole}_unsuspended_at`]: null,
        [`${targetRole}_deleted`]: false,
        [`${targetRole}_deletion_reason`]: null,
        [`${targetRole}_deleted_at`]: null,
        [`${targetRole}_restored_at`]: null,
        [`${targetRole}_joined_at`]: null,
        updated_at: deletedAt,
      });

      return res.json({
        success: true,
        data: {
          id,
          role: targetRole,
          accountDeleted: false,
          remainingRoles,
          deletedListings,
          deletedRetreats,
          authDeleted: false,
          deletedAt,
        },
      });
    }

    // Preserve the user's name on any disputes before removing their profile so historical records retain it
    const preservedName = fullNameFromProfile(profileData, '');
    if (preservedName) {
      try {
        const [seekerDisputesSnap, healerDisputesSnap] = await Promise.all([
          getDocs(query(collection(db, 'disputes'), where('seekerId', '==', id))),
          getDocs(query(collection(db, 'disputes'), where('healerId', '==', id))),
        ]);
        const namePatches = [];
        seekerDisputesSnap.forEach((d) => {
          if (!d.data()?.seekerName) {
            namePatches.push(updateDoc(d.ref, { seekerName: preservedName }));
          }
        });
        healerDisputesSnap.forEach((d) => {
          if (!d.data()?.healerName) {
            namePatches.push(updateDoc(d.ref, { healerName: preservedName }));
          }
        });
        if (namePatches.length > 0) {
          await Promise.all(namePatches);
        }
      } catch (preserveErr) {
        console.warn('⚠️ Failed to snapshot user name on disputes before deletion:', preserveErr?.message || preserveErr);
      }
    }

    // No other roles remain: permanently delete the Firestore profile document and Firebase Auth user
    await deleteDoc(profileRef);

    let authDeleted = false;
    try {
      const { initAdmin } = require('../config/firebaseAdmin');
      const adminApp = initAdmin();
      await adminApp.auth().deleteUser(id);
      authDeleted = true;
    } catch (authErr) {
      if (authErr?.code === 'auth/user-not-found') {
        authDeleted = true;
      } else {
        console.warn('⚠️ Firebase Auth user deletion skipped or failed:', authErr?.message || authErr);
      }
    }

    return res.json({
      success: true,
      data: {
        id,
        role: targetRole,
        accountDeleted: true,
        remainingRoles: [],
        deletedListings,
        deletedRetreats,
        authDeleted,
        deletedAt,
      },
    });
  } catch (error) {
    console.error('❌ Error permanently deleting user:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const listAuthUsers = async (req, res) => {
  try {
    // 1. Try fetching via Firebase Admin SDK if service account / admin credentials are present
    try {
      const { initAdmin } = require('../config/firebaseAdmin');
      const adminApp = initAdmin();
      
      let allUsers = [];
      let nextPageToken;

      do {
        const result = await adminApp.auth().listUsers(1000, nextPageToken);
        const mapped = result.users.map((u) => {
          let providers = [];
          if (Array.isArray(u.providerData) && u.providerData.length > 0) {
            providers = u.providerData.map(p => p.providerId).filter(Boolean);
          }
          if (providers.length === 0 && u.providerId) {
            providers = [u.providerId];
          }
          if (providers.length === 0) {
            providers = ['password'];
          }

          // Search for email in providerData if top-level u.email is missing
          const providerEmail = Array.isArray(u.providerData)
            ? u.providerData.find((p) => p && p.email)?.email
            : null;
          const email = u.email || providerEmail || '';

          return {
            uid: u.uid,
            email,
            phoneNumber: u.phoneNumber || null,
            displayName: u.displayName || (u.phoneNumber ? `Phone User (${u.phoneNumber})` : null),
            creationTime: u.metadata?.creationTime || null,
            lastSignInTime: u.metadata?.lastSignInTime || u.metadata?.creationTime || null,
            emailVerified: Boolean(u.emailVerified),
            providers,
          };
        });
        allUsers = allUsers.concat(mapped);
        nextPageToken = result.pageToken;
      } while (nextPageToken);

      const sortByCreatedDesc = (arr) => arr.sort((a, b) => {
        const timeA = a.creationTime ? new Date(a.creationTime).getTime() : 0;
        const timeB = b.creationTime ? new Date(b.creationTime).getTime() : 0;
        return timeB - timeA;
      });

      if (allUsers.length > 0) {
        return res.json({
          success: true,
          data: sortByCreatedDesc(allUsers),
          totalCount: allUsers.length,
          source: 'firebase-admin-auth',
        });
      }
    } catch (adminErr) {
      console.warn('⚠️ Firebase Admin Auth listUsers not available or uncredentialed:', adminErr.message);
      console.log('🔄 Falling back to Firestore profiles database query for registered users list...');
    }

    // 2. Fallback: Query registered user profiles directly from Firestore database
    const db = getDatabase();
    if (!db) {
      return res.status(500).json({ success: false, error: 'Database connection not initialized' });
    }

    const profilesSnap = await getDocs(query(collection(db, PROFILES_COLLECTION), limit(1000)));
    const firestoreUsers = profilesSnap.docs
      .map((docSnap) => {
        const d = docSnap.data() || {};
        const email = d.email || d.contact_email || d.user_email || d.userEmail || d.account_email || d.mail || '';
        
        // Skip profiles without a valid email address
        if (!email || !email.includes('@')) return null;

        const creationTime = toIsoOrNull(d.created_at || d.createdAt || d.joined_at);
        const rawLastSignIn = toIsoOrNull(d.last_sign_in || d.last_login || d.lastLogin || d.last_login_at || d.last_active_at || d.updated_at);
        const lastSignInTime = rawLastSignIn || creationTime;

        const rawProvider = d.provider || d.auth_provider || d.provider_id || d.signInProvider || d.sign_in_provider || d.authProvider;
        let providers = [];
        if (Array.isArray(d.providers) && d.providers.length > 0) {
          providers = d.providers;
        } else if (Array.isArray(d.providerData) && d.providerData.length > 0) {
          providers = d.providerData.map(p => typeof p === 'string' ? p : (p.providerId || p.id)).filter(Boolean);
        } else if (d.google_id || d.googleId || d.is_google) {
          providers = ['google.com'];
        } else if (d.apple_id || d.appleId || d.is_apple) {
          providers = ['apple.com'];
        } else if (rawProvider) {
          providers = [rawProvider];
        } else {
          providers = ['password'];
        }

        return {
          uid: docSnap.id,
          email,
          displayName: fullNameFromProfile(d, null),
          creationTime,
          lastSignInTime,
          emailVerified: Boolean(d.email_verified || d.is_verified || d.emailVerified || d.email_verified_at),
          providers,
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        const timeA = a.creationTime ? new Date(a.creationTime).getTime() : 0;
        const timeB = b.creationTime ? new Date(b.creationTime).getTime() : 0;
        return timeB - timeA;
      });

    return res.json({
      success: true,
      data: firestoreUsers,
      totalCount: firestoreUsers.length,
      source: 'firestore-profiles',
    });
  } catch (error) {
    console.error('❌ Error listing auth users:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

const sendHealerVerificationStatusEmail = async ({ email, name, status, reason }) => {
  if (!email) return { emailSent: false, emailError: 'No recipient email' };
  try {
    const transporter = getEmailTransporter();
    if (!transporter || !process.env.EMAIL_USER) {
      return { emailSent: false, emailError: 'Email service not configured' };
    }

    const fromEmail = process.env.EMAIL_USER;
    const healerAppUrl = (process.env.HEALER_APP_URL || 'https://healer.ultrahealers.com').replace(/\/+$/, '');
    const greeting = name ? `Hi ${name},` : 'Hi there,';
    const cleanReason = reason ? String(reason).trim() : '';
    const escapedReason = cleanReason.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br/>');

    let subject = 'Update on your UltraHealers healer verification';
    let heading = 'Healer Verification Update';
    let bodyHtml = '';
    let bodyText = '';

    if (status === 'verified') {
      subject = 'Your UltraHealers healer account is now verified';
      heading = 'Your Healer Account Is Verified';
      bodyHtml = `<p style="margin:0 0 14px;color:#334155;line-height:1.6;">Great news! Your UltraHealers healer account has been approved and verified. Your profile and active listings are now live and visible to seekers, and your profile now displays the Verified badge.</p>
        <p style="margin:22px 0;"><a href="${healerAppUrl}/dashboard" style="display:inline-block;background-color:#01A3B4;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:14px;">Go to Healer Dashboard</a></p>`;
      bodyText = `Great news! Your UltraHealers healer account has been approved and verified. Your profile and active listings are now live and visible to seekers.\n\nGo to Healer Dashboard: ${healerAppUrl}/dashboard`;
    } else if (status === 'rejected') {
      subject = 'Your UltraHealers healer verification status was updated';
      heading = 'Verification Status Updated';
      const reasonBlock = escapedReason
        ? `<div style="margin:16px 0;padding:14px 16px;background:#f8fafc;border-left:4px solid #01A3B4;border-radius:6px;color:#334155;font-size:14px;line-height:1.6;"><strong>Note from our team:</strong><br/>${escapedReason}</div>`
        : '';
      bodyHtml = `<p style="margin:0 0 14px;color:#334155;line-height:1.6;">Your healer account verification status has been updated to <strong>Not Approved</strong>. Your profile and listings remain hidden from seeker search until verification is approved.</p>${reasonBlock}<p style="margin:0 0 14px;color:#334155;line-height:1.6;">You may review your healer profile and submit a new verification request whenever you are ready.</p>
        <p style="margin:22px 0;"><a href="${healerAppUrl}/edit-profile" style="display:inline-block;background-color:#01A3B4;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:14px;">Review Profile</a></p>`;
      bodyText = `Your healer account verification status has been updated to Not Approved. Your profile and listings remain hidden from seeker search until verification is approved.${cleanReason ? `\n\nNote from our team:\n${cleanReason}` : ''}\n\nYou may review your healer profile and submit a new verification request whenever you are ready: ${healerAppUrl}/edit-profile`;
    } else {
      subject = 'Your UltraHealers healer verification status was updated';
      heading = 'Verification Status Updated';
      const reasonBlock = escapedReason
        ? `<div style="margin:16px 0;padding:14px 16px;background:#f8fafc;border-left:4px solid #01A3B4;border-radius:6px;color:#334155;font-size:14px;line-height:1.6;"><strong>Note from our team:</strong><br/>${escapedReason}</div>`
        : '';
      bodyHtml = `<p style="margin:0 0 14px;color:#334155;line-height:1.6;">Your healer account verification status has been changed to <strong>Unverified</strong>. Your profile and listings are temporarily hidden from seeker search until verification is re-approved.</p>${reasonBlock}<p style="margin:22px 0;"><a href="${healerAppUrl}/edit-profile" style="display:inline-block;background-color:#01A3B4;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:14px;">Review Profile</a></p>`;
      bodyText = `Your healer account verification status has been changed to Unverified. Your profile and listings are temporarily hidden from seeker search until verification is re-approved.${cleanReason ? `\n\nNote from our team:\n${cleanReason}` : ''}\n\nReview Profile: ${healerAppUrl}/edit-profile`;
    }

    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;padding:24px;color:#1e293b;">
        <h2 style="margin:0 0 14px;color:#0f172a;font-size:20px;">${heading}</h2>
        <p style="margin:0 0 14px;color:#334155;line-height:1.6;">${greeting}</p>
        ${bodyHtml}
        <p style="margin:20px 0 0;color:#64748b;font-size:13px;">Warm regards,<br/>The UltraHealers Team</p>
      </div>
    `;
    const text = `${greeting}\n\n${bodyText}\n\nWarm regards,\nThe UltraHealers Team`;

    await transporter.sendMail({
      from: `UltraHealers <${fromEmail}>`,
      replyTo: fromEmail,
      to: email,
      subject,
      text,
      html,
    });
    return { emailSent: true, emailError: null };
  } catch (err) {
    console.warn('⚠️ Failed to send healer verification email:', err?.message || err);
    return { emailSent: false, emailError: err?.message || 'Failed to send email' };
  }
};

const submitHealerVerification = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ success: false, error: 'Healer ID is required' });
    }

    const profileRef = doc(db, PROFILES_COLLECTION, id);
    const profileSnap = await getDoc(profileRef);
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Healer profile not found' });
    }

    const profile = profileSnap.data() || {};
    const currentStatus = getHealerVerificationStatus(profile);
    if (currentStatus === 'verified') {
      return res.json({
        success: true,
        data: {
          id,
          verified: true,
          verificationStatus: 'verified',
          message: 'Your healer account is already verified.',
        },
      });
    }

    const nowIso = new Date().toISOString();
    const hasCredentials =
      (Array.isArray(profile.credentials) && profile.credentials.length > 0) ||
      (Array.isArray(profile.licenses) && profile.licenses.length > 0);

    await updateDoc(profileRef, {
      healer_verification_status: 'pending_review',
      verification_status: 'pending_review',
      is_verified: false,
      verified: false,
      healer_verification_submitted_at: nowIso,
      verification_submitted_at: nowIso,
      healer_verification_reason: null,
      verification_reason: null,
      updated_at: nowIso,
    });

    return res.json({
      success: true,
      data: {
        id,
        verified: false,
        verificationStatus: 'pending_review',
        submittedAt: nowIso,
        hasCredentials,
      },
    });
  } catch (error) {
    console.error('❌ Error submitting healer verification:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const updateUserVerification = (targetRole) => async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const { verified, status, reason } = req.body || {};

    let nextStatus = null;
    if (typeof status === 'string' && VALID_HEALER_VERIFICATION_STATUSES.includes(status.toLowerCase().trim())) {
      nextStatus = status.toLowerCase().trim();
    } else if (typeof verified === 'boolean') {
      nextStatus = verified ? 'verified' : 'unverified';
    } else {
      return res.status(400).json({
        success: false,
        error: 'verified (boolean) or valid status (verified, rejected, unverified, pending_review) is required',
      });
    }

    const isVerified = nextStatus === 'verified';

    const profileRef = doc(db, PROFILES_COLLECTION, id);
    const profileSnap = await getDoc(profileRef);
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const profile = profileSnap.data() || {};
    const updatedAt = new Date().toISOString();
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;

    if (targetRole === 'healer') {
      // Decoupled from email verification: never modify email_verified or Firebase Auth emailVerified
      await updateDoc(profileRef, {
        healer_verification_status: nextStatus,
        verification_status: nextStatus,
        is_verified: isVerified,
        verified: isVerified,
        healer_verified_at: isVerified ? updatedAt : null,
        verified_at: isVerified ? updatedAt : null,
        unverified_at: isVerified ? null : updatedAt,
        healer_verification_reason: cleanReason,
        verification_reason: cleanReason,
        updated_at: updatedAt,
      });

      let recipientEmail =
        profile.email || profile.contact_email || profile.user_email || profile.userEmail || '';
      if (!recipientEmail) {
        try {
          const { initAdmin } = require('../config/firebaseAdmin');
          const authUser = await initAdmin().auth().getUser(id);
          recipientEmail = authUser?.email || '';
        } catch (authLookupErr) {
          console.warn('⚠️ Could not look up healer email from Firebase Auth:', authLookupErr?.message || authLookupErr);
        }
      }

      const emailResult = await sendHealerVerificationStatusEmail({
        email: recipientEmail,
        name: fullNameFromProfile(profile, ''),
        status: nextStatus,
        reason: cleanReason,
      });

      return res.json({
        success: true,
        data: {
          id,
          role: targetRole,
          verified: isVerified,
          verificationStatus: nextStatus,
          reason: cleanReason,
          emailSent: emailResult.emailSent,
          emailError: emailResult.emailError,
          updatedAt,
        },
      });
    }

    // Seeker verification remains email verification
    await updateDoc(profileRef, {
      is_verified: isVerified,
      verified: isVerified,
      verification_status: nextStatus,
      email_verified: isVerified,
      verified_at: isVerified ? updatedAt : null,
      unverified_at: isVerified ? null : updatedAt,
      verification_reason: cleanReason,
      updated_at: updatedAt,
    });

    // Best-effort sync with Firebase Auth emailVerified flag for seekers
    let authSynced = false;
    try {
      const { initAdmin } = require('../config/firebaseAdmin');
      const adminApp = initAdmin();
      await adminApp.auth().updateUser(id, { emailVerified: isVerified });
      authSynced = true;
    } catch (authErr) {
      console.warn('⚠️ Firebase Auth emailVerified sync skipped or failed:', authErr?.message || authErr);
    }

    return res.json({
      success: true,
      data: {
        id,
        role: targetRole,
        verified: isVerified,
        verificationStatus: nextStatus,
        reason: cleanReason,
        authSynced,
        updatedAt,
      },
    });
  } catch (error) {
    console.error('❌ Error updating user verification:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

module.exports = {
  listHealers,
  listSeekers,
  getHealerDetail,
  getSeekerDetail,
  updateUserSuspension,
  updateUserSoftDelete,
  updateUserVerification,
  submitHealerVerification,
  permanentDeleteUser,
  listAuthUsers,
};
