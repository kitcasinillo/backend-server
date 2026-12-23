const { collection, deleteDoc, doc, getDoc, getDocs, limit, query, updateDoc, where } = require('firebase/firestore');
const { getDatabase } = require('../config/database');
const { getEmailTransporter } = require('../config/email');
const { getProfileRoles, queryProfilesByRole } = require('../utils/profileRoles');
const { isActiveOrUnfinishedBooking } = require('../utils/bookingStatus');
const {
  VALID_HEALER_VERIFICATION_STATUSES,
  getHealerVerificationStatus,
  isHealerProfileVerified,
} = require('../utils/healerVerification');

const PROFILES_COLLECTION = 'profiles';
const BOOKINGS_COLLECTION = 'bookings';
const RETREAT_BOOKINGS_COLLECTION = 'retreat_bookings';
const LISTINGS_COLLECTION = 'listings';
const RETREAT_LISTINGS_COLLECTION = 'retreat_listings';

const queryDocsByHealerOwnership = async (db, collectionName, healerId) => {
  const [byHealerId, byHostId, byUserId] = await Promise.all([
    getDocs(query(collection(db, collectionName), where('healerId', '==', healerId))),
    getDocs(query(collection(db, collectionName), where('hostId', '==', healerId))),
    getDocs(query(collection(db, collectionName), where('userId', '==', healerId))),
  ]);
  const deduped = new Map();
  for (const snap of [byHealerId, byHostId, byUserId]) {
    for (const d of snap.docs || []) {
      if (!deduped.has(d.id)) deduped.set(d.id, d);
    }
  }
  return Array.from(deduped.values());
};

const isActiveListingStatus = (status) => {
  const normalized = String(status || '').toLowerCase().trim();
  return ['active', 'approved', 'published', 'live'].includes(normalized);
};

const syncHealerContentStatus = async (db, healerId, { shouldDisable, reason, updatedAt }) => {
  const result = { affectedListings: 0, affectedRetreats: 0 };

  const processCollection = async (collectionName, counterKey) => {
    const ownedDocs = await queryDocsByHealerOwnership(db, collectionName, healerId);
    const updates = [];

    for (const itemDoc of ownedDocs) {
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
  if (typeof data.seeker_verified === 'boolean') return data.seeker_verified;
  const seekerStatus = String(data.seeker_verification_status || '').toLowerCase().trim();
  if (seekerStatus === 'verified') return true;
  if (seekerStatus === 'unverified' || seekerStatus === 'rejected' || seekerStatus === 'pending') return false;
  if (typeof data.email_verified === 'boolean') return data.email_verified;
  const status = String(data.verification_status || '').toLowerCase().trim();
  if (status === 'verified') return true;
  if (status === 'unverified' || status === 'rejected' || status === 'pending') return false;
  if (typeof data.is_verified === 'boolean') return data.is_verified;
  if (typeof data.verified === 'boolean') return data.verified;
  return false;
};

const buildCounterpartRoleMigration = (previous = {}, targetRole) => {
  const otherRole = targetRole === 'healer' ? 'seeker' : 'healer';
  const roles = getProfileRoles(previous);
  if (!roles.includes(otherRole)) return {};

  const hasOtherScopedState =
    previous[`${otherRole}_status`] !== undefined ||
    previous[`${otherRole}_suspended`] !== undefined ||
    previous[`${otherRole}_deleted`] !== undefined;
  if (hasOtherScopedState) return {};

  const otherCurrent = userStatusFromProfile(previous, otherRole);
  if (otherCurrent === 'Deleted') {
    return {
      [`${otherRole}_status`]: 'deleted',
      [`${otherRole}_deleted`]: true,
      [`${otherRole}_suspended`]: false,
    };
  }
  if (otherCurrent === 'Suspended') {
    return {
      [`${otherRole}_status`]: 'suspended',
      [`${otherRole}_suspended`]: true,
      [`${otherRole}_deleted`]: false,
    };
  }
  return {
    [`${otherRole}_status`]: 'active',
    [`${otherRole}_suspended`]: false,
    [`${otherRole}_deleted`]: false,
  };
};

const revokeTokensIfAllRolesRestricted = async (uid, mergedProfile) => {
  const roles = getProfileRoles(mergedProfile);
  const rolesToCheck = roles.length > 0 ? roles : ['healer', 'seeker'];
  const allRestricted = rolesToCheck.every((role) => {
    const st = userStatusFromProfile(mergedProfile, role);
    return st === 'Suspended' || st === 'Deleted';
  });
  if (!allRestricted) return false;

  try {
    const { initAdmin } = require('../config/firebaseAdmin');
    await initAdmin().auth().revokeRefreshTokens(uid);
    return true;
  } catch (err) {
    console.warn('⚠️ Failed to revoke refresh tokens for restricted user:', err?.message || err);
    return false;
  }
};

const mapHealerListItem = (profileDoc, earnedFromBookings = 0) => {
  const d = profileDoc.data() || {};
  const subscription = d.subscription_type === 'premium' || d.is_premium === true ? 'Premium' : 'Free';
  const verificationStatus = getHealerVerificationStatus(d);
  const profileEarned = toNumber(d.total_earned || d.earnings_total || d.totalEarnings || d.total_income, 0);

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
    totalEarned: earnedFromBookings > 0 ? earnedFromBookings : profileEarned,
    joinedDate: toIsoOrNull(d.created_at || d.createdAt || d.joined_at) || null,
    avatarUrl: d.profile_picture || d.avatar_url || d.photo_url || '',
    location: d.location || d.city || d.address || '',
    stripeAccountId: d.stripe_account_id || '',
    rating: toNumber(d.rating, 0),
    reviewCount: toNumber(d.review_count || d.reviews_count || d.total_reviews, 0),
  };
};

const mapSeekerListItem = (profileDoc, authDisplayName = null, spentFromBookings = 0) => {
  const d = profileDoc.data() || {};
  const profileSpent = toNumber(d.total_spent || d.lifetime_spend || d.totalSpent, 0);

  return {
    id: profileDoc.id,
    name: seekerNameFromProfile(d, authDisplayName, 'Seeker'),
    email: d.email || d.contact_email || '',
    status: userStatusFromProfile(d, 'seeker'),
    verified: isProfileVerified(d),
    totalSpent: spentFromBookings > 0 ? spentFromBookings : profileSpent,
    joinedDate: toIsoOrNull(d.created_at || d.createdAt || d.joined_at) || null,
    avatarUrl: d.profile_picture || d.avatar_url || d.photo_url || '',
    location: d.location || d.city || d.address || '',
  };
};

const inferBookingType = (data = {}, defaultType = 'session') => {
  if (data.bookingType) return String(data.bookingType).toLowerCase() === 'retreat' ? 'retreat' : 'session';
  if (data.type) return String(data.type).toLowerCase() === 'retreat' ? 'retreat' : 'session';
  if (data.retreatListingId || data.retreatId) return 'retreat';
  if (defaultType === 'retreat') return 'retreat';
  const joined = [data.format, data.modality, data.listingTitle, data.title].filter(Boolean).join(' ').toLowerCase();
  return joined.includes('retreat') ? 'retreat' : 'session';
};

const summarizeBookingStatus = (status) => {
  if (typeof status === 'string' && status.trim()) return status.trim().toLowerCase();
  if (status && typeof status === 'object') {
    if (status.refunded === true || String(status.state || '').toLowerCase() === 'refunded') return 'refunded';
    if (
      status['booking-cancelled'] === true ||
      status['cancelled-by-healer'] === true ||
      status['cancelled-by-seeker'] === true ||
      String(status.state || '').toLowerCase() === 'cancelled'
    ) {
      return 'cancelled';
    }
    if (status['booking-marked-as-complete-by-healer'] || status['booking-marked-as-complete-by-seeker']) return 'completed';
    if (status['booking-confirmed-by-healer']) return 'confirmed';
    if (status['invite-email-to-healer'] || status['invite-email-to-seeker']) return 'pending_confirmation';
    if (status.state) return String(status.state).toLowerCase();
    return 'created';
  }
  return 'unknown';
};

const toTimestampMs = (iso) => {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? 0 : ms;
};

const buildBookingSummary = (bookingDoc, options = {}) => {
  const { defaultType = 'session', seekerNameMap = null } = options;
  const d = bookingDoc.data() || {};
  const bookingType = inferBookingType(d, defaultType);
  const seekerId = d.seekerId || d.seeker_id || d.userId || null;
  const resolvedSeekerName =
    d.seekerName ||
    d.seeker_name ||
    (seekerNameMap && seekerId ? seekerNameMap.get(seekerId) : null) ||
    null;

  return {
    id: bookingDoc.id,
    bookingType,
    listingId: d.listingId || d.retreatListingId || null,
    title:
      d.title ||
      d.listingTitle ||
      d.retreatTitle ||
      d.serviceName ||
      d.sessionType ||
      (bookingType === 'retreat' ? 'Retreat Booking' : 'Session Booking'),
    status: summarizeBookingStatus(d.status),
    paymentStatus: d.paymentStatus || d.payment_status || null,
    amount: toNumber(d.amount || d.totalAmount || d.price || d.paymentAmount, 0),
    currency: d.currency || 'USD',
    sessionDate: toIsoOrNull(d.sessionDate || d.session_date || d.startDate || d.date),
    createdAt: toIsoOrNull(d.created_at || d.createdAt),
    healerId: d.healerId || d.hostId || null,
    healerName: d.healerName || d.hostName || null,
    seekerId,
    seekerName: resolvedSeekerName,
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

const parseDateBoundary = (value, isEnd = false) => {
  if (value === undefined || value === null || String(value).trim() === '') {
    return { valid: true, ms: null };
  }
  const parsed = new Date(String(value).trim());
  if (Number.isNaN(parsed.getTime())) {
    return { valid: false, ms: null };
  }
  if (isEnd) {
    parsed.setUTCHours(23, 59, 59, 999);
  } else {
    parsed.setUTCHours(0, 0, 0, 0);
  }
  return { valid: true, ms: parsed.getTime() };
};

const parseJoinedDateMs = (value) => {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
};

const parsePriceParam = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') {
    return { valid: true, num: null };
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    return { valid: false, num: null };
  }
  return { valid: true, num };
};

const aggregateBookingTotalsByRole = async (db, role) => {
  const totals = new Map();
  try {
    const [sessionSnap, retreatSnap] = await Promise.all([
      getDocs(collection(db, BOOKINGS_COLLECTION)),
      getDocs(collection(db, RETREAT_BOOKINGS_COLLECTION)),
    ]);

    for (const snap of [sessionSnap, retreatSnap]) {
      for (const bookingDoc of snap.docs || []) {
        const d = bookingDoc.data() || {};
        const status = summarizeBookingStatus(d.status);
        if (status === 'cancelled' || status === 'refunded') continue;

        const ownerId =
          role === 'healer'
            ? d.healerId || d.hostId || d.healer_id || null
            : d.seekerId || d.seeker_id || d.userId || null;
        if (!ownerId) continue;

        const amount = toNumber(d.amount || d.totalAmount || d.price || d.paymentAmount, 0);
        if (amount <= 0) continue;

        totals.set(ownerId, (totals.get(ownerId) || 0) + amount);
      }
    }
  } catch (err) {
    console.warn(`⚠️ Could not aggregate booking totals for ${role}s:`, err?.message || err);
  }
  return totals;
};

const listHealers = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) throw new Error('Database not initialized');

    const search = String(req.query.q || '').toLowerCase().trim();
    const requestedStatus = String(req.query.status || '').trim();
    const requestedSubscription = String(req.query.subscription || '').trim();
    const requestedVerificationStatus = String(req.query.verificationStatus || '').toLowerCase().trim();
    const startDate = req.query.startDate;
    const endDate = req.query.endDate;

    const startParsed = parseDateBoundary(startDate, false);
    if (!startParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid startDate parameter' });
    }
    const endParsed = parseDateBoundary(endDate, true);
    if (!endParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid endDate parameter' });
    }

    const minPriceParsed = parsePriceParam(req.query.minPrice);
    if (!minPriceParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid minPrice parameter' });
    }
    const maxPriceParsed = parsePriceParam(req.query.maxPrice);
    if (!maxPriceParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid maxPrice parameter' });
    }

    const [docs, earningsByHealer] = await Promise.all([
      listProfilesByRole('healer'),
      aggregateBookingTotalsByRole(db, 'healer'),
    ]);

    const allHealers = docs.map((d) => mapHealerListItem(d, earningsByHealer.get(d.id) || 0));

    const inRange = allHealers.filter((item) => {
      if (startParsed.ms === null && endParsed.ms === null) return true;
      const joinedMs = parseJoinedDateMs(item.joinedDate);
      if (joinedMs === null) return false;
      return (startParsed.ms === null || joinedMs >= startParsed.ms) && (endParsed.ms === null || joinedMs <= endParsed.ms);
    });
    const newSignupsInRange = inRange.length;

    const normalizedStatus = requestedStatus.toLowerCase();
    const normalizedSubscription = requestedSubscription.toLowerCase();

    const results = inRange
      .filter((item) => matchesSearch(item, search))
      .filter((item) => !normalizedStatus || item.status.toLowerCase() === normalizedStatus)
      .filter((item) => !normalizedSubscription || item.subscription.toLowerCase() === normalizedSubscription)
      .filter((item) => !requestedVerificationStatus || requestedVerificationStatus === 'all' || item.verificationStatus === requestedVerificationStatus)
      .filter((item) => minPriceParsed.num === null || item.totalEarned >= minPriceParsed.num)
      .filter((item) => maxPriceParsed.num === null || item.totalEarned <= maxPriceParsed.num)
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
        minPrice: req.query.minPrice ?? '',
        maxPrice: req.query.maxPrice ?? '',
      },
    });
  } catch (error) {
    console.error('❌ Error listing healers for admin:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const listSeekers = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) throw new Error('Database not initialized');

    const search = String(req.query.q || '').toLowerCase().trim();
    const requestedStatus = String(req.query.status || '').trim();
    const startDate = req.query.startDate;
    const endDate = req.query.endDate;

    const startParsed = parseDateBoundary(startDate, false);
    if (!startParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid startDate parameter' });
    }
    const endParsed = parseDateBoundary(endDate, true);
    if (!endParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid endDate parameter' });
    }

    const minPriceParsed = parsePriceParam(req.query.minPrice);
    if (!minPriceParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid minPrice parameter' });
    }
    const maxPriceParsed = parsePriceParam(req.query.maxPrice);
    if (!maxPriceParsed.valid) {
      return res.status(400).json({ success: false, error: 'Invalid maxPrice parameter' });
    }

    const [docs, spentBySeeker] = await Promise.all([
      listProfilesByRole('seeker'),
      aggregateBookingTotalsByRole(db, 'seeker'),
    ]);

    const authNameMap = await getAuthDisplayNamesByUids(docs.map((d) => d.id));
    const allSeekers = docs.map((d) => mapSeekerListItem(d, authNameMap.get(d.id) || null, spentBySeeker.get(d.id) || 0));

    const inRange = allSeekers.filter((item) => {
      if (startParsed.ms === null && endParsed.ms === null) return true;
      const joinedMs = parseJoinedDateMs(item.joinedDate);
      if (joinedMs === null) return false;
      return (startParsed.ms === null || joinedMs >= startParsed.ms) && (endParsed.ms === null || joinedMs <= endParsed.ms);
    });
    const newSignupsInRange = inRange.length;

    const normalizedStatus = requestedStatus.toLowerCase();

    const results = inRange
      .filter((item) => matchesSearch(item, search))
      .filter((item) => !normalizedStatus || item.status.toLowerCase() === normalizedStatus)
      .filter((item) => minPriceParsed.num === null || item.totalSpent >= minPriceParsed.num)
      .filter((item) => maxPriceParsed.num === null || item.totalSpent <= maxPriceParsed.num)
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
        minPrice: req.query.minPrice ?? '',
        maxPrice: req.query.maxPrice ?? '',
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
    
    // Fetch all session & retreat bookings associated with this healer (without arbitrary limit before sorting)
    const [sessionBookingsSnap, retreatByHealerSnap, retreatByHostSnap] = await Promise.all([
      getDocs(query(collection(db, BOOKINGS_COLLECTION), where('healerId', '==', id))),
      getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('healerId', '==', id))),
      getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('hostId', '==', id))),
    ]);

    const combinedBookingEntries = [];
    const seenBookingIds = new Set();

    for (const bookingDoc of sessionBookingsSnap.docs || []) {
      if (!seenBookingIds.has(bookingDoc.id)) {
        seenBookingIds.add(bookingDoc.id);
        combinedBookingEntries.push({ doc: bookingDoc, defaultType: 'session' });
      }
    }
    for (const snap of [retreatByHealerSnap, retreatByHostSnap]) {
      for (const bookingDoc of snap.docs || []) {
        if (!seenBookingIds.has(bookingDoc.id)) {
          seenBookingIds.add(bookingDoc.id);
          combinedBookingEntries.push({ doc: bookingDoc, defaultType: 'retreat' });
        }
      }
    }

    const totalEarnedFromBookings = combinedBookingEntries.reduce((sum, entry) => {
      const d = entry.doc.data() || {};
      return sum + toNumber(d.amount || d.totalAmount || d.price || d.paymentAmount, 0);
    }, 0);

    // Resolve seeker display names for any bookings that only store seekerId
    const missingSeekerIds = Array.from(
      new Set(
        combinedBookingEntries
          .map(({ doc: bDoc }) => bDoc.data() || {})
          .filter((d) => !d.seekerName && !d.seeker_name && (d.seekerId || d.seeker_id || d.userId))
          .map((d) => d.seekerId || d.seeker_id || d.userId)
      )
    );

    const seekerNameMap = new Map();
    if (missingSeekerIds.length > 0) {
      const seekerSnaps = await Promise.all(
        missingSeekerIds.map((sid) => getDoc(doc(db, PROFILES_COLLECTION, sid)).catch(() => null))
      );
      seekerSnaps.forEach((snap, idx) => {
        if (snap && snap.exists()) {
          seekerNameMap.set(missingSeekerIds[idx], fullNameFromProfile(snap.data() || {}, 'Seeker'));
        }
      });
    }

    const bookings = combinedBookingEntries
      .map(({ doc: bookingDoc, defaultType }) =>
        buildBookingSummary(bookingDoc, { defaultType, seekerNameMap })
      )
      .sort((a, b) => {
        const bTime = toTimestampMs(b.createdAt) || toTimestampMs(b.sessionDate);
        const aTime = toTimestampMs(a.createdAt) || toTimestampMs(a.sessionDate);
        if (bTime !== aTime) return bTime - aTime;
        return String(b.sessionDate || b.createdAt || '').localeCompare(String(a.sessionDate || a.createdAt || ''));
      });

    const verificationStatus = getHealerVerificationStatus(profile);
    const verificationHistory = buildHealerVerificationHistory(profile);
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
      verificationHistory,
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
      totalBookings: bookings.length,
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
      totalBookings: bookings.length,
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

    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    if (targetRole === 'healer' && suspended && !cleanReason) {
      return res.status(400).json({ success: false, error: 'A reason is required when suspending a healer account.' });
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
    const counterpartMigration = buildCounterpartRoleMigration(previous, targetRole);

    const patch = {
      ...counterpartMigration,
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
    };

    await updateDoc(profileRef, patch);

    const tokensRevoked = suspended
      ? await revokeTokensIfAllRolesRestricted(id, { ...previous, ...patch })
      : false;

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
        tokensRevoked,
        updatedAt,
        ...contentSync,
      },
    });
  } catch (error) {
    console.error('❌ Error updating admin user suspension:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const countActiveBookingsForUserRole = async (db, userId, targetRole) => {
  const sessionSnap = await getDocs(
    query(
      collection(db, BOOKINGS_COLLECTION),
      where(targetRole === 'healer' ? 'healerId' : 'seekerId', '==', userId)
    )
  );

  const retreatDocsMap = new Map();
  if (targetRole === 'healer') {
    const [byHealerId, byHostId] = await Promise.all([
      getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('healerId', '==', userId))),
      getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('hostId', '==', userId))),
    ]);
    for (const snap of [byHealerId, byHostId]) {
      for (const d of snap.docs || []) {
        if (!retreatDocsMap.has(d.id)) retreatDocsMap.set(d.id, d);
      }
    }
  } else {
    const bySeekerId = await getDocs(
      query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('seekerId', '==', userId))
    );
    for (const d of bySeekerId.docs || []) {
      if (!retreatDocsMap.has(d.id)) retreatDocsMap.set(d.id, d);
    }
  }

  const activeSessionCount = (sessionSnap.docs || []).filter((d) => isActiveOrUnfinishedBooking(d.data())).length;
  const activeRetreatCount = Array.from(retreatDocsMap.values()).filter((d) =>
    isActiveOrUnfinishedBooking(d.data())
  ).length;

  return {
    activeBookingCount: activeSessionCount + activeRetreatCount,
    activeSessionCount,
    activeRetreatCount,
  };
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

    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    if (targetRole === 'healer' && deleted && !cleanReason) {
      return res.status(400).json({ success: false, error: 'A reason is required when deleting a healer account.' });
    }

    const profileRef = doc(db, PROFILES_COLLECTION, id);
    const profileSnap = await getDoc(profileRef);
    if (!profileSnap.exists()) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Block soft-deletion if active/unfinished session or retreat bookings exist for this role
    if (deleted) {
      const { activeBookingCount } = await countActiveBookingsForUserRole(db, id, targetRole);
      if (activeBookingCount > 0) {
        return res.status(409).json({
          success: false,
          error: `Cannot soft-delete ${targetRole} while ${activeBookingCount} active or unfinished booking(s) exist.`,
          activeBookingCount,
        });
      }
    }

    const previous = profileSnap.data() || {};
    const previousStatus = userStatusFromProfile(previous, targetRole);
    const wasRoleSuspended = previous[`${targetRole}_suspended`] === true;
    const restoredStatus = wasRoleSuspended ? 'suspended' : 'active';
    const nextStatus = deleted ? 'deleted' : restoredStatus;
    const updatedAt = new Date().toISOString();
    const counterpartMigration = buildCounterpartRoleMigration(previous, targetRole);

    const patch = {
      ...counterpartMigration,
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
    };

    await updateDoc(profileRef, patch);

    const tokensRevoked = deleted
      ? await revokeTokensIfAllRolesRestricted(id, { ...previous, ...patch })
      : false;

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
        tokensRevoked,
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

    // Block permanent deletion if active/unfinished bookings exist for this role
    const { activeBookingCount } = await countActiveBookingsForUserRole(db, id, targetRole);

    if (activeBookingCount > 0) {
      return res.status(409).json({
        success: false,
        error: `Cannot permanently delete ${targetRole} while ${activeBookingCount} active or unfinished booking(s) exist.`,
        activeBookingCount,
      });
    }

    // Resolve user's name & email BEFORE removing the role/profile so historical records retain them
    const authNameMap = await getAuthDisplayNamesByUids([id]);
    const authDisplayName = authNameMap.get(id) || null;
    const preservedName =
      (targetRole === 'seeker'
        ? seekerNameFromProfile(profileData, authDisplayName, '')
        : fullNameFromProfile(profileData, '')) ||
      seekerNameFromProfile(profileData, authDisplayName, '');
    const preservedEmail = profileData.email || profileData.contact_email || '';

    let archivedListings = 0;
    let archivedRetreats = 0;

    // Keep historical listings & retreats hidden and deactivated (with owner name/email snapshot)
    // instead of hard-deleting them when deleting a healer role or the entire account
    if (targetRole === 'healer' || remainingRoles.length === 0) {
      const [listingDocs, retreatDocs] = await Promise.all([
        queryDocsByHealerOwnership(db, LISTINGS_COLLECTION, id),
        queryDocsByHealerOwnership(db, RETREAT_LISTINGS_COLLECTION, id),
      ]);

      const buildArchivePatch = (itemData = {}) => {
        const currentStatusStr = String(itemData.status || '').toLowerCase().trim();
        const prevStatus =
          itemData.previous_status ||
          (currentStatusStr && currentStatusStr !== 'deleted' ? itemData.status : 'inactive');
        const patch = {
          previous_status: prevStatus,
          status: 'deleted',
          is_deleted: true,
          disabled_by_account_status: true,
          disabled_reason: 'healer_permanently_deleted',
          owner_permanently_deleted: true,
          deleted_at: itemData.deleted_at || deletedAt,
          deleted_reason: itemData.deleted_reason || 'Healer account permanently deleted',
          updated_at: deletedAt,
          updatedAt: deletedAt,
        };
        if (preservedName) {
          if (!itemData.healerName) patch.healerName = preservedName;
          if (!itemData.hostName) patch.hostName = preservedName;
        }
        if (preservedEmail) {
          if (!itemData.healerEmail) patch.healerEmail = preservedEmail;
          if (!itemData.hostEmail) patch.hostEmail = preservedEmail;
        }
        return patch;
      };

      await Promise.all([
        ...listingDocs.map((itemDoc) => updateDoc(itemDoc.ref, buildArchivePatch(itemDoc.data() || {}))),
        ...retreatDocs.map((itemDoc) => updateDoc(itemDoc.ref, buildArchivePatch(itemDoc.data() || {}))),
      ]);

      archivedListings = listingDocs.length;
      archivedRetreats = retreatDocs.length;
    }

    const deletedListings = archivedListings;
    const deletedRetreats = archivedRetreats;

    // Preserve the user's name on any disputes and bookings before removing the role/profile so historical records retain it
    if (preservedName) {
      try {
        const recordQueries = [];
        if (targetRole === 'seeker' || remainingRoles.length === 0) {
          recordQueries.push(
            getDocs(query(collection(db, 'disputes'), where('seekerId', '==', id))).then((snap) => ({ field: 'seekerName', snap })),
            getDocs(query(collection(db, BOOKINGS_COLLECTION), where('seekerId', '==', id))).then((snap) => ({ field: 'seekerName', snap })),
            getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('seekerId', '==', id))).then((snap) => ({ field: 'seekerName', snap }))
          );
        }
        if (targetRole === 'healer' || remainingRoles.length === 0) {
          recordQueries.push(
            getDocs(query(collection(db, 'disputes'), where('healerId', '==', id))).then((snap) => ({ field: 'healerName', snap })),
            getDocs(query(collection(db, BOOKINGS_COLLECTION), where('healerId', '==', id))).then((snap) => ({ field: 'healerName', snap })),
            getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('healerId', '==', id))).then((snap) => ({ field: 'healerName', snap })),
            getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('hostId', '==', id))).then((snap) => ({ field: 'hostName', snap }))
          );
        }
        const results = await Promise.all(recordQueries);
        const namePatches = [];
        for (const { field, snap } of results) {
          snap.forEach((d) => {
            if (!d.data()?.[field]) {
              namePatches.push(updateDoc(d.ref, { [field]: preservedName }));
            }
          });
        }
        if (namePatches.length > 0) {
          await Promise.all(namePatches);
        }
      } catch (preserveErr) {
        console.warn('⚠️ Failed to snapshot user name on historical records before deletion:', preserveErr?.message || preserveErr);
      }
    }

    // If another role remains (dual-role user), remove only targetRole and preserve the account for the remaining role
    if (remainingRoles.length > 0) {
      const nextPrimaryRole = remainingRoles[0];
      const dualRolePatch = {
        roles: remainingRoles,
        role: nextPrimaryRole,
        type: nextPrimaryRole,
        [`${targetRole}_status`]: 'permanently_deleted',
        [`${targetRole}_permanently_deleted`]: true,
        [`${targetRole}_suspended`]: false,
        [`${targetRole}_suspension_reason`]: null,
        [`${targetRole}_suspended_at`]: null,
        [`${targetRole}_unsuspended_at`]: null,
        [`${targetRole}_deleted`]: true,
        [`${targetRole}_deletion_reason`]: null,
        [`${targetRole}_deleted_at`]: deletedAt,
        [`${targetRole}_restored_at`]: null,
        [`${targetRole}_joined_at`]: null,
        updated_at: deletedAt,
      };
      if (targetRole === 'healer') {
        dualRolePatch.healer_verification_status = null;
        dualRolePatch.healer_verified_at = null;
        dualRolePatch.healer_verification_submitted_at = null;
        dualRolePatch.healer_verification_reason = null;
      }
      await updateDoc(profileRef, dualRolePatch);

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

    // Delete Firebase Auth user BEFORE removing Firestore profile so failed Auth deletion never leaves an orphaned Auth account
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
        console.error('❌ Firebase Auth user deletion failed; aborting profile deletion to avoid orphaned Auth user:', authErr?.message || authErr);
        return res.status(500).json({
          success: false,
          error: `Failed to delete authentication account: ${authErr?.message || 'Auth deletion error'}`,
          authDeleted: false,
        });
      }
    }

    // No other roles remain and Auth is deleted: permanently delete the Firestore profile document
    await deleteDoc(profileRef);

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

const buildHealerVerificationHistory = (profile = {}) => {
  if (Array.isArray(profile.healer_verification_history) && profile.healer_verification_history.length > 0) {
    return [...profile.healer_verification_history]
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        status: String(entry.status || 'unverified'),
        action: String(entry.action || 'updated'),
        timestamp: toIsoOrNull(entry.timestamp),
        actorRole: entry.actorRole === 'healer' ? 'healer' : 'admin',
        actorEmail: entry.actorEmail || null,
        actorId: entry.actorId || null,
        reason: entry.reason || null,
      }))
      .sort((a, b) => toTimestampMs(b.timestamp) - toTimestampMs(a.timestamp));
  }

  // Fallback synthesis from legacy timestamp fields for profiles without history array yet
  const synthetic = [];
  const submittedAt = toIsoOrNull(profile.healer_verification_submitted_at || profile.verification_submitted_at);
  const verifiedAt = toIsoOrNull(profile.healer_verified_at || profile.verified_at);
  const unverifiedAt = toIsoOrNull(profile.healer_unverified_at);
  const currentStatus = getHealerVerificationStatus(profile);
  const currentReason = profile.healer_verification_reason || profile.verification_reason || null;

  if (submittedAt) {
    synthetic.push({
      status: 'pending_review',
      action: 'submitted',
      timestamp: submittedAt,
      actorRole: 'healer',
      actorEmail: profile.email || profile.contact_email || null,
      actorId: null,
      reason: null,
    });
  }
  if (verifiedAt) {
    synthetic.push({
      status: 'verified',
      action: 'approved',
      timestamp: verifiedAt,
      actorRole: 'admin',
      actorEmail: null,
      actorId: null,
      reason: currentStatus === 'verified' ? currentReason : null,
    });
  }
  if (unverifiedAt) {
    synthetic.push({
      status: currentStatus === 'rejected' ? 'rejected' : 'unverified',
      action: currentStatus === 'rejected' ? 'rejected' : 'revoked',
      timestamp: unverifiedAt,
      actorRole: 'admin',
      actorEmail: null,
      actorId: null,
      reason: currentStatus !== 'verified' ? currentReason : null,
    });
  }

  return synthetic.sort((a, b) => toTimestampMs(b.timestamp) - toTimestampMs(a.timestamp));
};

const sendAdminHealerVerificationSubmittedEmail = async ({ db, healerId, name, email, credentialsCount, submittedAt }) => {
  try {
    const transporter = getEmailTransporter();
    if (!transporter || !process.env.EMAIL_USER) {
      return { emailSent: false, emailError: 'Email service not configured' };
    }

    let customAdminEmail = null;
    try {
      const settingsSnap = await getDoc(doc(db, 'settings', 'app_config'));
      if (settingsSnap.exists()) {
        const settingsData = settingsSnap.data() || {};
        customAdminEmail = settingsData.welcome_emails?.admin_email || settingsData.admin_email || null;
      }
    } catch (settingsErr) {
      console.warn('⚠️ Could not load admin email setting from DB:', settingsErr?.message || settingsErr);
    }

    const adminEmail =
      (customAdminEmail && String(customAdminEmail).trim()) ||
      process.env.ADMIN_NOTIFICATION_EMAIL ||
      process.env.ADMIN_EMAIL ||
      process.env.OWNER_EMAIL ||
      process.env.NOTIFICATION_EMAIL ||
      process.env.EMAIL_USER;

    if (!adminEmail) {
      return { emailSent: false, emailError: 'Admin recipient email not configured' };
    }

    const fromEmail = process.env.EMAIL_USER;
    const adminConsoleUrl = (process.env.ADMIN_CONSOLE_URL || 'https://admin.ultrahealers.com').replace(/\/+$/, '');
    const reviewUrl = `${adminConsoleUrl}/users/healers/${encodeURIComponent(healerId)}`;
    const healerName = name || email || healerId;
    const escapedName = String(healerName).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const escapedEmail = String(email || 'Not provided').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const submittedFormatted = submittedAt ? new Date(submittedAt).toUTCString() : new Date().toUTCString();

    const subject = `Healer Verification Request: ${healerName}`;
    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;padding:24px;color:#1e293b;">
        <h2 style="margin:0 0 14px;color:#0f172a;font-size:20px;">New Healer Verification Submission</h2>
        <p style="margin:0 0 16px;color:#334155;line-height:1.6;">A healer has submitted their profile and credentials for verification review.</p>
        <div style="margin:16px 0;padding:14px 16px;background:#f8fafc;border-left:4px solid #01A3B4;border-radius:6px;color:#334155;font-size:14px;line-height:1.7;">
          <strong>Healer:</strong> ${escapedName}<br/>
          <strong>Email:</strong> ${escapedEmail}<br/>
          <strong>Credentials Uploaded:</strong> ${credentialsCount}<br/>
          <strong>Submitted:</strong> ${submittedFormatted}
        </div>
        <p style="margin:22px 0;">
          <a href="${reviewUrl}" style="display:inline-block;background-color:#01A3B4;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:14px;">Review Healer Profile</a>
        </p>
        <p style="margin:20px 0 0;color:#64748b;font-size:13px;">UltraHealers Admin Notifications</p>
      </div>
    `;
    const text = `New Healer Verification Submission\n\nHealer: ${healerName}\nEmail: ${email || 'Not provided'}\nCredentials Uploaded: ${credentialsCount}\nSubmitted: ${submittedFormatted}\n\nReview Healer Profile: ${reviewUrl}`;

    await transporter.sendMail({
      from: `UltraHealers <${fromEmail}>`,
      replyTo: fromEmail,
      to: adminEmail,
      subject,
      text,
      html,
    });
    return { emailSent: true, emailError: null };
  } catch (err) {
    console.warn('⚠️ Failed to send admin verification submission alert:', err?.message || err);
    return { emailSent: false, emailError: err?.message || 'Failed to send admin alert' };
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
    if (req.authUser && req.authUser.uid !== id && req.authUser.claims?.admin !== true) {
      return res.status(403).json({ success: false, error: 'You can only submit verification for your own healer profile.' });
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
    const credentialsCount =
      (Array.isArray(profile.credentials) ? profile.credentials.length : 0) +
      (Array.isArray(profile.licenses) ? profile.licenses.length : 0);
    const hasCredentials = credentialsCount > 0;

    if (!hasCredentials) {
      return res.status(400).json({
        success: false,
        error: 'Please upload at least one credential or license in Edit Profile before submitting for verification.',
      });
    }

    const existingHistory = Array.isArray(profile.healer_verification_history)
      ? profile.healer_verification_history
      : [];
    const healerEmail =
      req.authUser?.email || profile.email || profile.contact_email || profile.user_email || profile.userEmail || null;
    const nextHistory = [
      ...existingHistory,
      {
        status: 'pending_review',
        action: 'submitted',
        timestamp: nowIso,
        actorRole: 'healer',
        actorEmail: healerEmail,
        actorId: req.authUser?.uid || id,
        reason: null,
      },
    ];

    await updateDoc(profileRef, {
      healer_verification_status: 'pending_review',
      healer_verification_submitted_at: nowIso,
      healer_verification_reason: null,
      healer_verification_history: nextHistory,
      updated_at: nowIso,
    });

    const adminAlertResult = await sendAdminHealerVerificationSubmittedEmail({
      db,
      healerId: id,
      name: fullNameFromProfile(profile, ''),
      email: healerEmail,
      credentialsCount,
      submittedAt: nowIso,
    });

    return res.json({
      success: true,
      data: {
        id,
        verified: false,
        verificationStatus: 'pending_review',
        submittedAt: nowIso,
        hasCredentials,
        adminNotified: adminAlertResult.emailSent,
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
      if ((nextStatus === 'rejected' || nextStatus === 'unverified') && !cleanReason) {
        return res.status(400).json({
          success: false,
          error: 'A reason is required when rejecting or revoking healer verification.',
        });
      }

      const existingHistory = Array.isArray(profile.healer_verification_history)
        ? profile.healer_verification_history
        : [];
      const historyAction =
        nextStatus === 'verified'
          ? 'approved'
          : nextStatus === 'rejected'
            ? 'rejected'
            : nextStatus === 'pending_review'
              ? 'submitted'
              : 'revoked';
      const nextHistory = [
        ...existingHistory,
        {
          status: nextStatus,
          action: historyAction,
          timestamp: updatedAt,
          actorRole: 'admin',
          actorEmail: req.adminUser?.email || req.authUser?.email || null,
          actorId: req.adminUser?.uid || req.authUser?.uid || null,
          reason: cleanReason,
        },
      ];

      // Role-scoped healer verification: never mutate shared seeker/email verification fields
      await updateDoc(profileRef, {
        healer_verification_status: nextStatus,
        healer_verified_at: isVerified ? updatedAt : null,
        healer_unverified_at: isVerified ? null : updatedAt,
        healer_verification_reason: cleanReason,
        healer_verification_history: nextHistory,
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
          verificationHistory: buildHealerVerificationHistory({
            ...profile,
            healer_verification_history: nextHistory,
          }),
          emailSent: emailResult.emailSent,
          emailError: emailResult.emailError,
          updatedAt,
        },
      });
    }

    // Seeker verification remains email verification (role-scoped so healer_verification_status is never overwritten)
    const seekerVerificationPatch = {
      seeker_verified: isVerified,
      seeker_verification_status: nextStatus,
      email_verified: isVerified,
      seeker_verified_at: isVerified ? updatedAt : null,
      seeker_unverified_at: isVerified ? null : updatedAt,
      seeker_verification_reason: cleanReason,
      updated_at: updatedAt,
    };
    // Preserve healer verification status if this dual-role profile hasn't migrated healer_verification_status yet
    if (getProfileRoles(profile).includes('healer') && !profile.healer_verification_status) {
      seekerVerificationPatch.healer_verification_status = getHealerVerificationStatus(profile);
    }
    await updateDoc(profileRef, seekerVerificationPatch);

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
