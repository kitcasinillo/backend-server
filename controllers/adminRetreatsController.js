const { collection, deleteDoc, doc, getDoc, getDocs, limit, query, updateDoc, where } = require('firebase/firestore');
const { getDatabase } = require('../config/database');
const { isActiveOrUnfinishedBooking } = require('../utils/bookingStatus');

const RETREAT_LISTINGS_COLLECTION = 'retreat_listings';
const BOOKINGS_COLLECTION = 'bookings';
const RETREAT_BOOKINGS_COLLECTION = 'retreat_bookings';
const PROFILES_COLLECTION = 'profiles';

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
  const raw = String(value || '').trim().toLowerCase();
  if (isDeleted === true || raw === 'deleted') return 'deleted';
  if (!raw) return 'draft';
  if (['active', 'approved', 'published', 'live'].includes(raw)) return 'active';
  if (['inactive', 'hidden', 'paused'].includes(raw)) return 'inactive';
  if (['full', 'sold_out', 'soldout'].includes(raw)) return 'full';
  if (['finished', 'completed', 'ended', 'done'].includes(raw)) return 'finished';
  if (['pending_review', 'pending', 'review'].includes(raw)) return 'pending_review';
  return raw;
};

const loadProfiles = async (db) => {
  const profileSnap = await getDocs(query(collection(db, PROFILES_COLLECTION), limit(500)));
  return new Map(profileSnap.docs.map((profileDoc) => {
    const data = profileDoc.data() || {};
    const name = `${data.first_name || ''} ${data.last_name || ''}`.trim() || data.display_name || data.name || 'Unknown User';
    return [profileDoc.id, {
      id: profileDoc.id,
      name,
      email: data.email || data.contact_email || '',
      avatar: data.photo_url || data.avatar || '',
    }];
  }));
};

const sanitizeRichText = (value) => typeof value === 'string' ? value.trim() : '';

const buildRetreatBase = (id, data, profileMap) => {
  const host = profileMap.get(data.healerId || data.hostId || data.userId || '') || null;
  const price = toNumber(data.pricePerPerson || data.price, 0);
  const capacity = Math.max(0, toNumber(data.maxParticipants || data.capacity, 0));
  const bookedSpots = Math.max(0, toNumber(data.bookedSpots || data.booked_spots || data.participantsBooked || data.participants, 0));
  const status = normalizeStatus(data.status, data.is_deleted === true);

  return {
    id,
    hostId: data.healerId || data.hostId || data.userId || '',
    hostName: data.healerName || data.hostName || host?.name || 'Hosted Retreat',
    hostAvatar: host?.avatar || '',
    hostEmail: data.contactEmail || data.hostEmail || host?.email || '',
    title: data.title || data.name || 'Untitled Retreat',
    location: data.location || data.city || data.country || 'Unknown location',
    startDate: toIsoOrNull(data.startDate || data.start_date),
    endDate: toIsoOrNull(data.endDate || data.end_date),
    price,
    currency: data.currency || 'USD',
    capacity,
    bookedSpots,
    status,
    revenue: bookedSpots * price,
    imageUrl: data.coverImageUrl || (Array.isArray(data.images) && data.images[0]) || '',
    shortDescription: data.description || data.shortDescription || '',
    longDescription: data.detailedDescription || data.longDescription || data.description || '',
    bookingPerks: Array.isArray(data.bookingPerks) ? data.bookingPerks : [],
    createdAt: toIsoOrNull(data.createdAt || data.created_at),
    updatedAt: toIsoOrNull(data.updatedAt || data.updated_at),
    deletedAt: toIsoOrNull(data.deleted_at || data.deletedAt),
    deletedBy: data.deleted_by || data.deletedBy || null,
    deletedReason: data.deleted_reason || data.deletedReason || null,
    previousStatus: data.previous_status || null,
    ownerPermanentlyDeleted: data.owner_permanently_deleted === true,
  };
};

const loadRetreatBookings = async (db) => {
  const bookingSnap = await getDocs(query(collection(db, BOOKINGS_COLLECTION), limit(800)));
  return bookingSnap.docs.map((bookingDoc) => ({ id: bookingDoc.id, ...(bookingDoc.data() || {}) }));
};

const groupEnrollmentsByRetreat = (bookings, profileMap) => {
  const grouped = new Map();

  for (const booking of bookings) {
    const joined = [booking.format, booking.modality, booking.listingTitle, booking.title].filter(Boolean).join(' ').toLowerCase();
    const isRetreat = joined.includes('retreat');
    if (!isRetreat || !booking.listingId) continue;

    const seeker = profileMap.get(booking.seekerId || '') || null;
    const enrollment = {
      id: booking.id,
      name: booking.seekerName || seeker?.name || 'Unknown Seeker',
      email: booking.seekerEmail || seeker?.email || '',
      amount: toNumber(booking.amount, 0),
      date: toIsoOrNull(booking.createdAt || booking.created_at || booking.sessionDate),
      status: booking.paymentStatus || 'pending',
      bookingStatus: typeof booking.status === 'string'
        ? booking.status
        : (booking.status?.['booking-marked-as-complete-by-seeker']
          ? 'completed'
          : booking.status?.['booking-confirmed-by-healer']
            ? 'confirmed'
            : 'pending_confirmation'),
    };

    const list = grouped.get(booking.listingId) || [];
    list.push(enrollment);
    grouped.set(booking.listingId, list);
  }

  return grouped;
};

const computeDerivedRetreat = (base, enrollments) => {
  const bookedSpots = Math.max(0, enrollments.length || base.bookedSpots || 0);
  const revenue = enrollments.reduce((sum, item) => sum + toNumber(item.amount, 0), 0);
  const safeRevenue = Number.isFinite(revenue) && revenue > 0 ? revenue : bookedSpots * toNumber(base.price, 0);
  const capacity = Math.max(0, toNumber(base.capacity, 0));
  const status = base.status === 'deleted'
    ? 'deleted'
    : (capacity > 0 && bookedSpots >= capacity ? 'full' : base.status);

  return {
    ...base,
    capacity,
    bookedSpots,
    revenue: Number.isFinite(safeRevenue) ? safeRevenue : 0,
    status,
  };
};

const loadActiveBookingsForRetreat = async (db, retreatId) => {
  const [bookingsSnap, byRetreatListingIdSnap, byRetreatIdSnap] = await Promise.all([
    getDocs(query(collection(db, BOOKINGS_COLLECTION), where('listingId', '==', retreatId))),
    getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('retreatListingId', '==', retreatId))),
    getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), where('retreatId', '==', retreatId))),
  ]);

  const seen = new Set();
  const activeBookings = [];

  for (const docSnap of [...bookingsSnap.docs, ...byRetreatListingIdSnap.docs, ...byRetreatIdSnap.docs]) {
    if (seen.has(docSnap.id)) continue;
    seen.add(docSnap.id);
    const data = docSnap.data() || {};
    if (isActiveOrUnfinishedBooking(data)) {
      activeBookings.push({ id: docSnap.id, data });
    }
  }

  return activeBookings;
};

const listAdminRetreats = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const [profileMap, retreatSnap, bookings, retreatBookingsSnap] = await Promise.all([
      loadProfiles(db),
      getDocs(query(collection(db, RETREAT_LISTINGS_COLLECTION), limit(300))),
      loadRetreatBookings(db),
      getDocs(query(collection(db, RETREAT_BOOKINGS_COLLECTION), limit(800))).catch(() => ({ docs: [] })),
    ]);

    const activeBookingIdsByRetreat = new Map();
    const recordActiveBooking = (retreatId, bookingId) => {
      if (!retreatId || !bookingId) return;
      if (!activeBookingIdsByRetreat.has(retreatId)) {
        activeBookingIdsByRetreat.set(retreatId, new Set());
      }
      activeBookingIdsByRetreat.get(retreatId).add(bookingId);
    };

    for (const booking of bookings) {
      if (booking.listingId && isActiveOrUnfinishedBooking(booking)) {
        recordActiveBooking(booking.listingId, booking.id);
      }
    }
    for (const docSnap of retreatBookingsSnap.docs || []) {
      const data = docSnap.data() || {};
      const retreatId = data.retreatListingId || data.retreatId || data.listingId || null;
      if (retreatId && isActiveOrUnfinishedBooking(data)) {
        recordActiveBooking(retreatId, docSnap.id);
      }
    }

    const enrollmentsByRetreat = groupEnrollmentsByRetreat(bookings, profileMap);
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilters = String(req.query.status || '').split(',').map((v) => v.trim()).filter(Boolean);
    const location = String(req.query.location || '').trim().toLowerCase();
    const priceMin = req.query.priceMin !== undefined ? Number(req.query.priceMin) : undefined;
    const priceMax = req.query.priceMax !== undefined ? Number(req.query.priceMax) : undefined;
    const startDateFrom = String(req.query.startDateFrom || '').trim();
    const startDateTo = String(req.query.startDateTo || '').trim();

    const allDerivedRetreats = retreatSnap.docs.map((docSnap) => {
      const base = buildRetreatBase(docSnap.id, docSnap.data() || {}, profileMap);
      const enrollments = enrollmentsByRetreat.get(docSnap.id) || [];
      const derived = computeDerivedRetreat(base, enrollments);
      const activeBookingCount = activeBookingIdsByRetreat.get(docSnap.id)?.size || 0;
      return {
        ...derived,
        activeBookingCount,
        canDelete: activeBookingCount === 0 && derived.status !== 'deleted',
      };
    });

    const retreats = allDerivedRetreats
      .filter((item) => {
        // Hide deleted retreats by default unless explicitly filtering for deleted
        if (statusFilters.length === 0 && item.status === 'deleted') return false;
        if (statusFilters.length > 0 && !statusFilters.includes(item.status)) return false;
        if (search) {
          const haystack = [item.title, item.location, item.hostName, item.hostEmail, item.id].filter(Boolean).join(' ').toLowerCase();
          if (!haystack.includes(search)) return false;
        }
        if (location && !String(item.location || '').toLowerCase().includes(location)) return false;
        if (priceMin !== undefined && item.price < priceMin) return false;
        if (priceMax !== undefined && item.price > priceMax) return false;
        if (startDateFrom || startDateTo) {
          if (!item.startDate) return false;
          const itemStart = new Date(item.startDate);
          if (Number.isNaN(itemStart.getTime())) return false;
          if (startDateFrom) {
            const fromDate = new Date(String(startDateFrom).includes('T') ? startDateFrom : `${startDateFrom}T00:00:00.000Z`);
            if (!Number.isNaN(fromDate.getTime()) && itemStart < fromDate) return false;
          }
          if (startDateTo) {
            const toDate = new Date(String(startDateTo).includes('T') ? startDateTo : `${startDateTo}T23:59:59.999Z`);
            if (!Number.isNaN(toDate.getTime()) && itemStart > toDate) return false;
          }
        }
        return true;
      })
      .sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || '')));

    const nonDeleted = allDerivedRetreats.filter((item) => item.status !== 'deleted');
    const summary = {
      total: nonDeleted.length,
      pending: nonDeleted.filter((item) => item.status === 'pending_review').length,
      active: nonDeleted.filter((item) => item.status === 'active').length,
      finished: nonDeleted.filter((item) => item.status === 'finished').length,
    };

    return res.json({ success: true, retreats, summary });
  } catch (error) {
    console.error('❌ Error listing admin retreats:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const getAdminRetreatById = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const [profileMap, retreatSnap, bookings, activeBookings] = await Promise.all([
      loadProfiles(db),
      getDoc(doc(db, RETREAT_LISTINGS_COLLECTION, id)),
      loadRetreatBookings(db),
      loadActiveBookingsForRetreat(db, id),
    ]);

    if (!retreatSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Retreat not found' });
    }

    const base = buildRetreatBase(id, retreatSnap.data() || {}, profileMap);
    const enrollmentsByRetreat = groupEnrollmentsByRetreat(bookings, profileMap);
    const enrollments = (enrollmentsByRetreat.get(id) || []).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const retreat = computeDerivedRetreat(base, enrollments);
    const activeBookingCount = activeBookings.length;

    return res.json({
      success: true,
      retreat: {
        ...retreat,
        activeBookingCount,
        canDelete: activeBookingCount === 0 && retreat.status !== 'deleted',
        enrollments,
      },
    });
  } catch (error) {
    console.error('❌ Error getting admin retreat detail:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const updateAdminRetreatStatus = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const { status } = req.body || {};
    const normalized = normalizeStatus(status);
    const allowed = new Set(['active', 'inactive', 'draft', 'pending_review', 'full', 'finished']);
    if (!allowed.has(normalized)) {
      return res.status(400).json({ success: false, error: 'Unsupported retreat status' });
    }

    const retreatRef = doc(db, RETREAT_LISTINGS_COLLECTION, id);
    const retreatSnap = await getDoc(retreatRef);
    if (!retreatSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Retreat not found' });
    }

    const existing = retreatSnap.data() || {};
    if (normalizeStatus(existing.status, existing.is_deleted === true) === 'deleted') {
      return res.status(400).json({ success: false, error: 'Cannot change status of a deleted retreat. Restore it first.' });
    }

    await updateDoc(retreatRef, {
      status: normalized,
      updatedAt: new Date().toISOString(),
    });

    return res.json({ success: true, data: { id, status: normalized } });
  } catch (error) {
    console.error('❌ Error updating admin retreat status:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const approveAdminRetreat = async (req, res) => {
  req.body = { ...(req.body || {}), status: 'active' };
  return updateAdminRetreatStatus(req, res);
};

const updateAdminRetreatFields = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const retreatRef = doc(db, RETREAT_LISTINGS_COLLECTION, id);
    const retreatSnap = await getDoc(retreatRef);
    if (!retreatSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Retreat not found' });
    }

    const payload = req.body || {};
    const updates = {
      title: typeof payload.title === 'string' ? payload.title.trim() : undefined,
      location: typeof payload.location === 'string' ? payload.location.trim() : undefined,
      price: payload.price !== undefined ? toNumber(payload.price, 0) : undefined,
      pricePerPerson: payload.price !== undefined ? toNumber(payload.price, 0) : undefined,
      capacity: payload.capacity !== undefined ? Math.max(0, toNumber(payload.capacity, 0)) : undefined,
      maxParticipants: payload.capacity !== undefined ? Math.max(0, toNumber(payload.capacity, 0)) : undefined,
      startDate: payload.startDate ? String(payload.startDate) : undefined,
      endDate: payload.endDate ? String(payload.endDate) : undefined,
      description: payload.shortDescription !== undefined ? sanitizeRichText(payload.shortDescription) : undefined,
      shortDescription: payload.shortDescription !== undefined ? sanitizeRichText(payload.shortDescription) : undefined,
      detailedDescription: payload.longDescription !== undefined ? sanitizeRichText(payload.longDescription) : undefined,
      longDescription: payload.longDescription !== undefined ? sanitizeRichText(payload.longDescription) : undefined,
      updatedAt: new Date().toISOString(),
    };

    Object.keys(updates).forEach((key) => updates[key] === undefined && delete updates[key]);
    await updateDoc(retreatRef, updates);

    return res.json({ success: true, data: { id, updated: updates } });
  } catch (error) {
    console.error('❌ Error updating retreat fields:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const messageAllRetreatSeekers = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const { subject, message } = req.body || {};
    if (!String(subject || '').trim() || !String(message || '').trim()) {
      return res.status(400).json({ success: false, error: 'subject and message are required' });
    }

    const bookingSnap = await getDocs(query(collection(db, BOOKINGS_COLLECTION), where('listingId', '==', id), limit(500)));
    const recipients = bookingSnap.docs
      .map((docSnap) => docSnap.data() || {})
      .filter((booking) => [booking.format, booking.modality, booking.listingTitle, booking.title].filter(Boolean).join(' ').toLowerCase().includes('retreat'))
      .map((booking) => ({
        seekerId: booking.seekerId || null,
        email: booking.seekerEmail || '',
        name: booking.seekerName || 'Unknown Seeker',
        subject: String(subject).trim(),
        message: String(message).trim(),
      }))
      .filter((recipient) => recipient.email);

    return res.json({
      success: true,
      data: {
        count: recipients.length,
        recipients,
        mode: 'mailto_fallback',
      },
    });
  } catch (error) {
    console.error('❌ Error building retreat seeker message payload:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const deleteAdminRetreat = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : null;
    const deletedBy = req.adminUser?.email || req.adminUser?.uid || (typeof req.body?.deletedBy === 'string' ? req.body.deletedBy.trim() : null);

    const retreatRef = doc(db, RETREAT_LISTINGS_COLLECTION, id);
    const retreatSnap = await getDoc(retreatRef);
    if (!retreatSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Retreat not found' });
    }

    const existing = retreatSnap.data() || {};
    const currentStatus = normalizeStatus(existing.status, existing.is_deleted === true);
    if (currentStatus === 'deleted') {
      return res.status(400).json({ success: false, error: 'Retreat is already deleted' });
    }

    const activeBookings = await loadActiveBookingsForRetreat(db, id);
    if (activeBookings.length > 0) {
      return res.status(409).json({
        success: false,
        error: `Cannot delete this retreat because it has ${activeBookings.length} active or unfinished booking${activeBookings.length === 1 ? '' : 's'}.`,
        activeBookingCount: activeBookings.length,
        activeBookingIds: activeBookings.map((b) => b.id),
      });
    }

    const nowIso = new Date().toISOString();
    const previousStatus = currentStatus !== 'deleted' ? currentStatus : 'inactive';
    await updateDoc(retreatRef, {
      previous_status: previousStatus,
      status: 'deleted',
      is_deleted: true,
      deleted_at: nowIso,
      deleted_by: deletedBy || null,
      deleted_by_role: 'admin',
      deleted_reason: reason || null,
      updatedAt: nowIso,
      updated_at: nowIso,
    });

    return res.json({
      success: true,
      data: {
        id,
        status: 'deleted',
        previousStatus,
        deletedAt: nowIso,
        deletedBy: deletedBy || null,
        deletedByRole: 'admin',
        deletedReason: reason || null,
      },
    });
  } catch (error) {
    console.error('❌ Error soft-deleting admin retreat:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const restoreAdminRetreat = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const restoredBy = req.adminUser?.email || req.adminUser?.uid || (typeof req.body?.restoredBy === 'string' ? req.body.restoredBy.trim() : null);

    const retreatRef = doc(db, RETREAT_LISTINGS_COLLECTION, id);
    const retreatSnap = await getDoc(retreatRef);
    if (!retreatSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Retreat not found' });
    }

    const existing = retreatSnap.data() || {};
    if (normalizeStatus(existing.status, existing.is_deleted === true) !== 'deleted') {
      return res.status(400).json({ success: false, error: 'Retreat is not deleted' });
    }
    if (existing.owner_permanently_deleted === true) {
      return res.status(400).json({
        success: false,
        error: 'Cannot restore this retreat because its owner account was permanently deleted.',
      });
    }

    const prevNormalized = normalizeStatus(existing.previous_status, false);
    const allowedRestore = new Set(['active', 'inactive', 'draft', 'pending_review', 'full', 'finished']);
    const restoredStatus = allowedRestore.has(prevNormalized) ? prevNormalized : 'inactive';
    const nowIso = new Date().toISOString();

    await updateDoc(retreatRef, {
      status: restoredStatus,
      is_deleted: false,
      deleted_at: null,
      deleted_by: null,
      deleted_by_role: null,
      deleted_reason: null,
      previous_status: null,
      restored_at: nowIso,
      restored_by: restoredBy || null,
      updatedAt: nowIso,
      updated_at: nowIso,
    });

    return res.json({
      success: true,
      data: {
        id,
        status: restoredStatus,
        restoredAt: nowIso,
        restoredBy: restoredBy || null,
      },
    });
  } catch (error) {
    console.error('❌ Error restoring admin retreat:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const permanentDeleteAdminRetreat = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const { id } = req.params;
    const retreatRef = doc(db, RETREAT_LISTINGS_COLLECTION, id);
    const retreatSnap = await getDoc(retreatRef);
    if (!retreatSnap.exists()) {
      return res.status(404).json({ success: false, error: 'Retreat not found' });
    }

    const existing = retreatSnap.data() || {};
    if (normalizeStatus(existing.status, existing.is_deleted === true) !== 'deleted') {
      return res.status(400).json({
        success: false,
        error: 'Retreat must be soft-deleted before it can be permanently deleted.',
      });
    }

    const activeBookings = await loadActiveBookingsForRetreat(db, id);
    if (activeBookings.length > 0) {
      return res.status(409).json({
        success: false,
        error: `Cannot permanently delete this retreat because it has ${activeBookings.length} active or unfinished booking${activeBookings.length === 1 ? '' : 's'}.`,
        activeBookingCount: activeBookings.length,
        activeBookingIds: activeBookings.map((b) => b.id),
      });
    }

    await deleteDoc(retreatRef);
    return res.json({
      success: true,
      data: {
        id,
        permanentlyDeleted: true,
        deletedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('❌ Error permanently deleting admin retreat:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

module.exports = {
  listAdminRetreats,
  getAdminRetreatById,
  updateAdminRetreatStatus,
  approveAdminRetreat,
  updateAdminRetreatFields,
  messageAllRetreatSeekers,
  deleteAdminRetreat,
  restoreAdminRetreat,
  permanentDeleteAdminRetreat,
};
