const { collection, doc, getDoc, getDocs, limit, query, updateDoc, where } = require('firebase/firestore');
const { getDatabase } = require('../config/database');
const { queryProfilesByRole } = require('../utils/profileRoles');
const { isActiveOrUnfinishedBooking } = require('../utils/bookingStatus');

const PROFILES_COLLECTION = 'profiles';
const LISTINGS_COLLECTION = 'listings';
const RETREAT_LISTINGS_COLLECTION = 'retreat_listings';
const BOOKINGS_COLLECTION = 'bookings';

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

const normalizeStatus = (value, isDeleted = false) => {
  const raw = String(value || '').toLowerCase().trim();
  if (isDeleted === true || raw === 'deleted') return 'Deleted';
  if (['active', 'approved', 'published', 'live'].includes(raw)) return 'Active';
  if (['pending', 'review', 'in_review', 'draft'].includes(raw)) return 'Pending';
  if (['rejected', 'declined'].includes(raw)) return 'Rejected';
  if (['hidden', 'archived', 'inactive', 'disabled'].includes(raw)) return 'Hidden';
  return 'Pending';
};

const mapListingCategory = (data = {}, source = 'session') => {
  if (source === 'retreat') return 'Retreat';
  return data.category || data.modality || data.service_category || data.type || 'Session';
};

const mapListingTitle = (data = {}, source = 'session') => {
  if (source === 'retreat') return data.title || data.name || 'Untitled Retreat';
  return data.title || data.service_name || data.name || 'Untitled Listing';
};

const mapDescription = (data = {}) => data.description || data.summary || data.about || '';

const summarizeBookingStatus = (status) => {
  if (typeof status === 'string') return status;
  if (status && typeof status === 'object') {
    if (status['booking-marked-as-complete-by-healer'] || status['booking-marked-as-complete-by-seeker']) return 'completed';
    if (status['booking-confirmed-by-healer']) return 'confirmed';
    if (status['invite-email-to-healer'] || status['invite-email-to-seeker']) return 'pending_confirmation';
    if (status.state) return String(status.state);
    return 'created';
  }
  return status ? String(status) : 'unknown';
};

const buildListingListItem = (docSnap, healerMap, source = 'session') => {
  const d = docSnap.data() || {};
  const healerId = d.healerId || d.hostId || d.userId || d.ownerId || null;
  const healer = healerId ? healerMap.get(healerId) : null;
  const status = normalizeStatus(d.status, d.is_deleted === true);

  return {
    id: docSnap.id,
    source,
    title: mapListingTitle(d, source),
    healerId,
    healerName: healer?.name || d.healerName || d.hostName || 'Unknown Healer',
    category: mapListingCategory(d, source),
    price: toNumber(d.price?.amount || d.price || d.session_price || d.amount || d.cost, 0),
    currency: d.price?.currency || d.currency || 'USD',
    status,
    rating: toNumber(d.rating || d.average_rating, 0),
    createdAt: toIsoOrNull(d.created_at || d.createdAt || d.submitted_at),
    featured: d.featured === true,
    location: d.location || d.city || d.address || '',
    rawStatus: d.status || null,
    deletedAt: toIsoOrNull(d.deleted_at || d.deletedAt),
    deletedBy: d.deleted_by || d.deletedBy || null,
    deletedReason: d.deleted_reason || d.deletedReason || null,
    previousStatus: d.previous_status || null,
    ownerPermanentlyDeleted: d.owner_permanently_deleted === true,
  };
};

const loadHealerMap = async (db) => {
  const healerDocs = await queryProfilesByRole(db, 'healer', 300);
  return new Map(healerDocs.map((profileDoc) => {
    const data = profileDoc.data() || {};
    const name = `${data.first_name || ''} ${data.last_name || ''}`.trim() || data.display_name || data.name || 'Unknown Healer';
    return [profileDoc.id, { id: profileDoc.id, name, email: data.email || data.contact_email || '' }];
  }));
};

const loadAllListings = async () => {
  const db = getDatabase();
  if (!db) throw new Error('Database not initialized');

  const [healerMap, sessionSnap] = await Promise.all([
    loadHealerMap(db),
    getDocs(query(collection(db, LISTINGS_COLLECTION), limit(300))),
  ]);

  const items = sessionSnap.docs.map((docSnap) => buildListingListItem(docSnap, healerMap, 'session'));

  return { db, healerMap, items };
};

const matchesSearch = (item, search) => {
  if (!search) return true;
  const haystack = [item.id, item.title, item.healerName, item.category, item.location]
    .filter(Boolean)
    .map((value) => String(value).toLowerCase());
  return haystack.some((value) => value.includes(search));
};

const listAdminListings = async (req, res) => {
  try {
    const { items } = await loadAllListings();
    const search = String(req.query.q || '').toLowerCase().trim();
    const requestedStatus = String(req.query.status || '').trim();
    const requestedSource = String(req.query.source || '').trim();

    const results = items
      .filter((item) => {
        // Hide deleted listings by default unless explicitly filtering for Deleted
        if (!requestedStatus && item.status === 'Deleted') return false;
        return true;
      })
      .filter((item) => matchesSearch(item, search))
      .filter((item) => !requestedStatus || item.status === requestedStatus)
      .filter((item) => !requestedSource || item.source === requestedSource)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    return res.json({
      success: true,
      results,
      filters: {
        q: req.query.q || '',
        status: requestedStatus || '',
        source: requestedSource || '',
      },
    });
  } catch (error) {
    console.error('❌ Error listing admin listings:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const loadBookingsForListing = async (db, listingId) => {
  const snapshot = await getDocs(query(collection(db, BOOKINGS_COLLECTION), where('listingId', '==', listingId)));
  return snapshot.docs.map((bookingDoc) => {
    const d = bookingDoc.data() || {};
    return {
      id: bookingDoc.id,
      amount: toNumber(d.amount || d.totalAmount || d.price || d.paymentAmount, 0),
      createdAt: toIsoOrNull(d.created_at || d.createdAt),
      sessionDate: toIsoOrNull(d.sessionDate || d.session_date || d.date),
      status: summarizeBookingStatus(d.status),
      seekerName: d.seekerName || null,
      healerName: d.healerName || null,
      isActiveOrUnfinished: isActiveOrUnfinishedBooking(d),
    };
  });
};

const getListingCollection = (source) => source === 'retreat' ? RETREAT_LISTINGS_COLLECTION : LISTINGS_COLLECTION;

const getAdminListingDetail = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const source = String(req.query.source || 'session').trim() === 'retreat' ? 'retreat' : 'session';
    const listingRef = doc(db, getListingCollection(source), id);
    const listingSnap = await getDoc(listingRef);

    if (!listingSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    const healerMap = await loadHealerMap(db);
    const base = buildListingListItem(listingSnap, healerMap, source);
    const raw = listingSnap.data() || {};
    const healer = base.healerId ? healerMap.get(base.healerId) : null;
    const bookings = await loadBookingsForListing(db, id);
    const totalBookings = bookings.length;
    const activeBookings = bookings.filter((booking) => booking.isActiveOrUnfinished);
    const activeBookingCount = activeBookings.length;
    const totalRevenue = bookings.reduce((sum, booking) => sum + booking.amount, 0);
    const completedBookings = bookings.filter((booking) => String(booking.status).toLowerCase().includes('complete')).length;
    const completionRate = totalBookings > 0 ? Math.round((completedBookings / totalBookings) * 100) : 0;

    const result = {
      ...base,
      healerEmail: healer?.email || raw.healerEmail || raw.hostEmail || raw.contactEmail || '',
      description: mapDescription(raw),
      durationMinutes: toNumber(raw.duration_minutes || raw.duration || raw.session_duration, 0),
      requiredInformation: Array.isArray(raw.required_information)
        ? raw.required_information
        : Array.isArray(raw.requiredInfo)
          ? raw.requiredInfo
          : [],
      images: Array.isArray(raw.images) ? raw.images : Array.isArray(raw.photos) ? raw.photos : [],
      bookingPerks: Array.isArray(raw.bookingPerks) ? raw.bookingPerks : [],
      featured: raw.featured === true,
      revisionHistory: Array.isArray(raw.revision_history) ? raw.revision_history : [],
      activeBookingCount,
      canDelete: activeBookingCount === 0 && base.status !== 'Deleted',
      performance: {
        totalBookings,
        completionRate,
        totalRevenue,
      },
      recentBookings: bookings
        .map(({ isActiveOrUnfinished, ...rest }) => rest)
        .sort((a, b) => String(b.sessionDate || b.createdAt || '').localeCompare(String(a.sessionDate || a.createdAt || '')))
        .slice(0, 20),
      rawListing: raw,
    };

    return res.json({ success: true, data: result });
  } catch (error) {
    console.error('❌ Error getting admin listing detail:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const updateAdminListingStatus = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const source = String(req.query.source || req.body?.source || 'session').trim() === 'retreat' ? 'retreat' : 'session';
    const { status } = req.body || {};
    const allowed = ['Active', 'Pending', 'Rejected', 'Hidden'];

    if (!allowed.includes(status)) {
      return res.status(400).json({ success: false, error: `status must be one of: ${allowed.join(', ')}` });
    }

    const nextRawStatus = status.toLowerCase();
    const listingRef = doc(db, getListingCollection(source), id);
    const listingSnap = await getDoc(listingRef);
    if (!listingSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    const existing = listingSnap.data() || {};
    if (normalizeStatus(existing.status, existing.is_deleted === true) === 'Deleted') {
      return res.status(400).json({ success: false, error: 'Cannot change status of a deleted listing. Restore it first.' });
    }

    const updatedAt = new Date().toISOString();
    await updateDoc(listingRef, {
      status: nextRawStatus,
      updated_at: updatedAt,
      admin_status_override: status,
    });

    return res.json({ success: true, data: { id, source, status, updatedAt } });
  } catch (error) {
    console.error('❌ Error updating admin listing status:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const deleteAdminListing = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const source = String(req.query.source || req.body?.source || 'session').trim() === 'retreat' ? 'retreat' : 'session';
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : null;
    const deletedBy = req.adminUser?.email || req.adminUser?.uid || (typeof req.body?.deletedBy === 'string' ? req.body.deletedBy.trim() : null);

    const listingRef = doc(db, getListingCollection(source), id);
    const listingSnap = await getDoc(listingRef);
    if (!listingSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    const existing = listingSnap.data() || {};
    const currentStatus = normalizeStatus(existing.status, existing.is_deleted === true);
    if (currentStatus === 'Deleted') {
      return res.status(400).json({ success: false, error: 'Listing is already deleted' });
    }

    const bookings = await loadBookingsForListing(db, id);
    const activeBookings = bookings.filter((booking) => booking.isActiveOrUnfinished);
    if (activeBookings.length > 0) {
      return res.status(409).json({
        success: false,
        error: `Cannot delete this listing because it has ${activeBookings.length} active or unfinished booking${activeBookings.length === 1 ? '' : 's'}.`,
        activeBookingCount: activeBookings.length,
        activeBookingIds: activeBookings.map((b) => b.id),
      });
    }

    const nowIso = new Date().toISOString();
    const previousRawStatus = String(existing.status || 'active').toLowerCase().trim();
    await updateDoc(listingRef, {
      previous_status: previousRawStatus !== 'deleted' ? previousRawStatus : 'hidden',
      status: 'deleted',
      is_deleted: true,
      deleted_at: nowIso,
      deleted_by: deletedBy || null,
      deleted_by_role: 'admin',
      deleted_reason: reason || null,
      updated_at: nowIso,
      updatedAt: nowIso,
    });

    return res.json({
      success: true,
      data: {
        id,
        source,
        status: 'Deleted',
        previousStatus: currentStatus,
        deletedAt: nowIso,
        deletedBy: deletedBy || null,
        deletedByRole: 'admin',
        deletedReason: reason || null,
      },
    });
  } catch (error) {
    console.error('❌ Error soft-deleting admin listing:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const restoreAdminListing = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const source = String(req.query.source || req.body?.source || 'session').trim() === 'retreat' ? 'retreat' : 'session';
    const restoredBy = req.adminUser?.email || req.adminUser?.uid || (typeof req.body?.restoredBy === 'string' ? req.body.restoredBy.trim() : null);

    const listingRef = doc(db, getListingCollection(source), id);
    const listingSnap = await getDoc(listingRef);
    if (!listingSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Listing not found' });
    }

    const existing = listingSnap.data() || {};
    if (normalizeStatus(existing.status, existing.is_deleted === true) !== 'Deleted') {
      return res.status(400).json({ success: false, error: 'Listing is not deleted' });
    }
    if (existing.owner_permanently_deleted === true) {
      return res.status(400).json({
        success: false,
        error: 'Cannot restore this listing because its owner account was permanently deleted.',
      });
    }

    const prevRaw = String(existing.previous_status || '').toLowerCase().trim();
    let restoredRawStatus = ['active', 'pending', 'rejected', 'hidden'].includes(prevRaw) ? prevRaw : 'hidden';
    let restoredAsHiddenDueToLimit = false;

    // Safe restore for free accounts: avoid pushing a free healer over their active listing limit
    if (source === 'session' && restoredRawStatus === 'active') {
      const healerId = existing.healerId || existing.hostId || existing.userId || existing.ownerId || null;
      if (healerId) {
        try {
          const [profileSnap, settingsSnap, activeListingsSnap] = await Promise.all([
            getDoc(doc(db, PROFILES_COLLECTION, healerId)),
            getDoc(doc(db, 'settings', 'app_config')),
            getDocs(
              query(
                collection(db, LISTINGS_COLLECTION),
                where('healerId', '==', healerId),
                where('status', '==', 'active')
              )
            ),
          ]);
          const profileData = profileSnap.exists() ? (profileSnap.data() || {}) : {};
          const isPremium = profileData.subscription_type === 'premium' || profileData.is_premium === true;
          if (!isPremium) {
            const settingsData = settingsSnap.exists() ? (settingsSnap.data() || {}) : {};
            const freeLimitRaw = Number(settingsData.listing_limit_free);
            const freeLimit = Number.isFinite(freeLimitRaw) && freeLimitRaw > 0 ? freeLimitRaw : 5;
            const currentActiveCount = (activeListingsSnap.docs || []).filter((d) => d.id !== id).length;
            if (currentActiveCount >= freeLimit) {
              restoredRawStatus = 'hidden';
              restoredAsHiddenDueToLimit = true;
            }
          }
        } catch (limitErr) {
          console.warn('⚠️ Could not verify healer listing limit during restore:', limitErr?.message || limitErr);
        }
      }
    }

    const restoredStatus = normalizeStatus(restoredRawStatus, false);
    const nowIso = new Date().toISOString();

    await updateDoc(listingRef, {
      status: restoredRawStatus,
      is_deleted: false,
      deleted_at: null,
      deleted_by: null,
      deleted_by_role: null,
      deleted_reason: null,
      previous_status: null,
      restored_at: nowIso,
      restored_by: restoredBy || null,
      updated_at: nowIso,
      updatedAt: nowIso,
    });

    return res.json({
      success: true,
      data: {
        id,
        source,
        status: restoredStatus,
        restoredAsHiddenDueToLimit,
        restoredAt: nowIso,
        restoredBy: restoredBy || null,
      },
    });
  } catch (error) {
    console.error('❌ Error restoring admin listing:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

module.exports = {
  listAdminListings,
  getAdminListingDetail,
  updateAdminListingStatus,
  deleteAdminListing,
  restoreAdminListing,
};