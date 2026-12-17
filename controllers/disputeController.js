const { getDatabase } = require('../config/database');
const { sendEvent } = require('../utils/n8n');
const { isAuthorizedAdmin } = require('../middleware/requireAdmin');
const {
  collection,
  addDoc,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  getDocs
} = require('firebase/firestore');

// Map textual outcome to status key
const outcomeStatusMap = {
  refund: 'resolved_refunded',
  partial_refund: 'resolved_partial_refund',
  credit: 'resolved_credit',
  deny: 'denied'
};

// Helper to determine account status from a Firestore profile document
function resolveAccountStatus(data, role) {
  if (!data) return 'deleted';

  if (role === 'healer' || role === 'seeker') {
    const roleStatus = data[`${role}_status`];
    const roleDeleted = data[`${role}_deleted`];
    const roleSuspended = data[`${role}_suspended`];
    const hasRoleScopedState =
      roleStatus !== undefined || roleDeleted !== undefined || roleSuspended !== undefined;

    if (hasRoleScopedState) {
      const explicitRole = String(roleStatus || '').toLowerCase();
      if (explicitRole === 'deleted' || roleDeleted === true) return 'deleted';
      if (explicitRole === 'suspended' || explicitRole === 'blocked' || explicitRole === 'inactive' || roleSuspended === true) return 'suspended';
      return 'active';
    }
  }

  const explicit = String(data.status || data.account_status || '').toLowerCase();
  if (explicit === 'deleted' || data.is_deleted === true || data.deleted === true) return 'deleted';
  if (explicit === 'suspended' || explicit === 'blocked' || explicit === 'inactive') return 'suspended';
  if (data.is_suspended === true || data.suspended === true || data.disabled === true || data.is_disabled === true) return 'suspended';
  return 'active';
}

function extractProfileName(data) {
  if (!data) return null;
  const first = data.first_name || '';
  const last = data.last_name || '';
  const full = `${first} ${last}`.trim();
  return full || data.display_name || data.name || data.username || null;
}

// Helper to resolve a user's display name from profile
async function resolveProfileName(db, userId) {
  try {
    if (!db || !userId) return null;
    const ref = doc(db, 'profiles', userId);
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    return extractProfileName(snap.data() || {});
  } catch (e) {
    console.warn('⚠️ Failed to resolve profile name for', userId, e?.message || e);
    return null;
  }
}

// Helper to resolve party name + account status with optional per-request profile cache
async function resolvePartyInfo(db, userId, role, storedName, profileCache) {
  let profileData = null;
  let profileExists = false;

  if (db && userId) {
    if (profileCache && profileCache.has(userId)) {
      const cached = profileCache.get(userId);
      profileExists = cached.exists;
      profileData = cached.data;
    } else {
      try {
        const snap = await getDoc(doc(db, 'profiles', userId));
        profileExists = snap.exists();
        profileData = profileExists ? (snap.data() || {}) : null;
      } catch (e) {
        console.warn('⚠️ Failed to load profile for', userId, e?.message || e);
      }
      if (profileCache) {
        profileCache.set(userId, { exists: profileExists, data: profileData });
      }
    }
  }

  const accountStatus = profileExists ? resolveAccountStatus(profileData, role) : 'deleted';
  const profileName = profileExists ? extractProfileName(profileData) : null;
  const normalizedStored = typeof storedName === 'string' && storedName.trim() ? storedName.trim() : null;
  const resolvedName = normalizedStored || profileName || null;

  return {
    name: resolvedName,
    accountStatus,
    shouldBackfillName: !normalizedStored && Boolean(profileName),
  };
}

// Enrich a dispute object with resolved seeker/healer names and account statuses, backfilling missing names in Firestore
async function enrichDisputeParties(db, disputeId, data, profileCache) {
  const [seekerInfo, healerInfo] = await Promise.all([
    resolvePartyInfo(db, data.seekerId, 'seeker', data.seekerName, profileCache),
    resolvePartyInfo(db, data.healerId, 'healer', data.healerName, profileCache),
  ]);

  const backfillPatch = {};
  if (seekerInfo.shouldBackfillName) backfillPatch.seekerName = seekerInfo.name;
  if (healerInfo.shouldBackfillName) backfillPatch.healerName = healerInfo.name;

  if (Object.keys(backfillPatch).length > 0 && db && disputeId) {
    updateDoc(doc(db, 'disputes', disputeId), backfillPatch).catch((err) => {
      console.warn('⚠️ Failed to backfill party names on dispute', disputeId, err?.message || err);
    });
  }

  return {
    ...data,
    seekerName: seekerInfo.name,
    healerName: healerInfo.name,
    seekerAccountStatus: seekerInfo.accountStatus,
    healerAccountStatus: healerInfo.accountStatus,
  };
}

// Helper: basic validation
function requireFields(obj, fields) {
  const missing = fields.filter((f) => obj[f] === undefined || obj[f] === null || obj[f] === '');
  if (missing.length) {
    const err = new Error(`Missing required fields: ${missing.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
}

// POST /api/disputes
const createDispute = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const body = req.body || {};
    requireFields(body, ['bookingId', 'seekerId', 'healerId', 'type', 'description']);

    // Prevent duplicate active disputes for the same booking
    const existingSnap = await getDocs(
      query(collection(db, 'disputes'), where('bookingId', '==', body.bookingId))
    );
    const activeExisting = existingSnap.docs.find((d) => !isDisputeClosed(d.data()?.status));
    if (activeExisting) {
      return res.status(409).json({
        success: false,
        error: 'An active dispute already exists for this booking.',
        existingDisputeId: activeExisting.id,
      });
    }

    const authUid = req.authUser?.uid || null;
    const requestedInitiator = String(body.initiatedBy || '').toLowerCase().trim();
    let initiatedBy = 'seeker';
    if (requestedInitiator === 'healer' && (!authUid || authUid === body.healerId)) {
      initiatedBy = 'healer';
    } else if (requestedInitiator === 'seeker' && (!authUid || authUid === body.seekerId)) {
      initiatedBy = 'seeker';
    } else if (authUid && authUid === body.healerId && authUid !== body.seekerId) {
      initiatedBy = 'healer';
    } else if (authUid && authUid === body.seekerId) {
      initiatedBy = 'seeker';
    } else if (requestedInitiator === 'healer') {
      initiatedBy = 'healer';
    }

    const nowIso = new Date().toISOString();
    const requestedAmount = body.requestedAmount || 0;
    const currency = body.currency || 'USD';
    const severity = body.severity || (body.type === 'safety' ? 'safety' : 'normal');

    // Resolve names before creating dispute
    const [seekerName, healerName] = await Promise.all([
      resolveProfileName(db, body.seekerId),
      resolveProfileName(db, body.healerId),
    ]);

    const disputeData = {
      bookingId: body.bookingId,
      seekerId: body.seekerId,
      healerId: body.healerId,
      seekerName: seekerName || body.seekerName || null,
      healerName: healerName || body.healerName || null,
      initiatedBy,
      type: body.type,
      status: 'open',
      severity,
      description: body.description,
      requestedAmount,
      currency,
      evidence: Array.isArray(body.evidence) ? body.evidence : [],
      messages: [],
      submittedAt: nowIso,
      responseDueAt: body.responseDueAt || new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      decisionDueAt: body.decisionDueAt || new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
      seekerEmail: body.seekerEmail || null,
      healerEmail: body.healerEmail || null,
      payments: body.payments || {},
      audit: {
        createdAt: nowIso,
        createdBy: authUid || (initiatedBy === 'healer' ? body.healerId : body.seekerId),
        initiatedBy,
      }
    };

    const disputesRef = collection(db, 'disputes');
    const createdRef = await addDoc(disputesRef, disputeData);

    // Emit webhook event for email notification / workflow
    try {
      await sendEvent('dispute.created', {
        id: createdRef.id,
        bookingId: disputeData.bookingId,
        type: disputeData.type,
        severity: disputeData.severity,
        status: disputeData.status,
        seekerName: seekerName || null,
        healerName: healerName || null,
        seeker: { id: disputeData.seekerId, email: disputeData.seekerEmail },
        healer: { id: disputeData.healerId, email: disputeData.healerEmail },
        requestedAmount: disputeData.requestedAmount,
        currency: disputeData.currency,
        submittedAt: disputeData.submittedAt,
        description: disputeData.description
      }, { meta: { source: 'backend:disputeController' } });
    } catch (n8nErr) {
      console.warn('⚠️ Failed to emit dispute.created:', n8nErr?.message || n8nErr);
    }

    return res.json({ success: true, id: createdRef.id, dispute: disputeData });
  } catch (err) {
    console.error('❌ Error creating dispute:', err);
    const code = err.statusCode || 500;
    res.status(code).json({ success: false, error: err.message });
  }
};

const toIsoOrNull = (value) => {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value?.toDate === 'function') return value.toDate().toISOString();
  if (typeof value?.seconds === 'number') return new Date(value.seconds * 1000).toISOString();
  return null;
};

const loadBookingSummaryForDispute = async (db, bookingId) => {
  if (!bookingId) return null;
  try {
    let bookingData = null;
    let bookingType = 'session';

    const sessionSnap = await getDoc(doc(db, 'bookings', String(bookingId)));
    if (sessionSnap.exists()) {
      bookingData = sessionSnap.data() || {};
    } else {
      const retreatSnap = await getDoc(doc(db, 'retreat_bookings', String(bookingId)));
      if (retreatSnap.exists()) {
        bookingData = retreatSnap.data() || {};
        bookingType = 'retreat';
      }
    }

    if (!bookingData) return null;

    const listingId = String(
      bookingData.listingId || bookingData.retreatListingId || bookingData.retreatId || ''
    );
    let listingTitle = String(
      bookingData.listingTitle || bookingData.retreatTitle || bookingData.title || bookingData.sessionTitle || ''
    ).trim();

    if (!listingTitle && listingId) {
      try {
        const listingCol = bookingType === 'retreat' ? 'retreat_listings' : 'listings';
        const listingSnap = await getDoc(doc(db, listingCol, listingId));
        if (listingSnap.exists()) {
          const ld = listingSnap.data() || {};
          listingTitle = String(ld.title || ld.name || '').trim();
        }
      } catch {
        // ignore listing lookup failure
      }
    }

    const rawAmount = bookingData.amount ?? bookingData.totalAmount ?? bookingData.price ?? bookingData.paymentAmount;
    const numericAmount = Number(rawAmount);
    const baseAmount = Number.isFinite(numericAmount) ? numericAmount : null;

    return {
      id: String(bookingId),
      bookingType,
      listingId,
      listingTitle: listingTitle || null,
      sessionDate: toIsoOrNull(
        bookingData.sessionDate ||
        bookingData.session_date ||
        bookingData.startDate ||
        bookingData.date ||
        bookingData.createdAt ||
        bookingData.created_at
      ),
      baseAmount,
      currency: String(bookingData.currency || 'USD').toUpperCase(),
      paymentIntentId:
        bookingData.paymentIntentId ||
        bookingData.payment_intent_id ||
        bookingData.stripePaymentIntentId ||
        bookingData.payments?.paymentIntentId ||
        null,
    };
  } catch (err) {
    console.warn('⚠️ Failed to load booking summary for dispute:', bookingId, err?.message || err);
    return null;
  }
};

// GET /api/disputes/:id
const getDispute = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });
    const id = req.params.id;
    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Not found' });
    const rawData = snap.data();
    const [enriched, bookingSummary] = await Promise.all([
      enrichDisputeParties(db, id, rawData, new Map()),
      loadBookingSummaryForDispute(db, rawData?.bookingId),
    ]);
    const responseDispute = {
      ...enriched,
      ...(bookingSummary
        ? {
            listingId: enriched.listingId || bookingSummary.listingId || '',
            listingTitle: enriched.listingTitle || bookingSummary.listingTitle || '',
            booking: bookingSummary,
          }
        : {}),
    };
    return res.json({ success: true, id, dispute: responseDispute });
  } catch (err) {
    console.error('❌ Error fetching dispute:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// GET /api/disputes
const listDisputes = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });
    const { status, type, seekerId, healerId } = req.query || {};

    // Build query with filters only to avoid Firestore composite index requirements
    const baseRef = collection(db, 'disputes');
    const filters = [];
    if (status) filters.push(where('status', '==', status));
    if (type) filters.push(where('type', '==', type));
    if (seekerId) filters.push(where('seekerId', '==', seekerId));
    if (healerId) filters.push(where('healerId', '==', healerId));

    const q = filters.length ? query(baseRef, ...filters) : query(baseRef);
    const snap = await getDocs(q);
    const profileCache = new Map();
    let items = await Promise.all(
      snap.docs.map(async (d) => {
        const enriched = await enrichDisputeParties(db, d.id, d.data(), profileCache);
        return { id: d.id, ...enriched };
      })
    );

    // Sort in-memory by submittedAt (newest first)
    items.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));

    return res.json({ success: true, disputes: items });
  } catch (err) {
    console.error('❌ Error listing disputes:', err);
    // Provide a more helpful hint if index errors occur
    const message = err?.message || 'Unknown error';
    return res.status(500).json({ success: false, error: message });
  }
};

// POST /api/disputes/:id/evidence
const addEvidence = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });
    const id = req.params.id;
    const { party, evidence } = req.body || {};
    if (!party || !evidence) return res.status(400).json({ success: false, error: 'party and evidence are required' });
    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Not found' });
    const data = snap.data();
    const nowIso = new Date().toISOString();
    const evItem = { party, ...evidence, createdAt: nowIso };
    const updated = { ...data, evidence: [...(data.evidence || []), evItem], updatedAt: nowIso };
    await setDoc(ref, updated, { merge: true });

    try {
      await sendEvent('dispute.updated', {
        id,
        bookingId: data.bookingId,
        status: updated.status,
        type: data.type,
        lastChange: 'evidence_added',
        party,
        evidence: evItem
      }, { meta: { source: 'backend:disputeController' } });
    } catch (n8nErr) {
      console.warn('⚠️ Failed to emit dispute.updated:', n8nErr?.message || n8nErr);
    }

    return res.json({ success: true, id, dispute: updated });
  } catch (err) {
    console.error('❌ Error adding evidence:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// POST /api/disputes/:id/respond (healer response)
const respond = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });
    const id = req.params.id;
    const { healerStatement, evidence } = req.body || {};
    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Not found' });
    const data = snap.data();
    const nowIso = new Date().toISOString();
    const cleanStatement = typeof healerStatement === 'string' ? healerStatement.trim() : '';
    const existingMessages = Array.isArray(data.messages) ? data.messages : [];
    const nextMessages = cleanStatement
      ? [
          ...existingMessages,
          {
            id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            senderId: req.authUser?.uid || data.healerId || null,
            senderRole: 'healer',
            senderName: data.healerName || 'Healer',
            text: cleanStatement,
            evidenceUrl: evidence?.url || null,
            createdAt: nowIso,
          },
        ]
      : existingMessages;
    const updated = {
      ...data,
      healerStatement: cleanStatement || data.healerStatement || null,
      messages: nextMessages,
      status: 'in_review',
      updatedAt: nowIso
    };
    if (evidence) {
      updated.evidence = [...(data.evidence || []), { party: 'healer', ...evidence, createdAt: nowIso }];
    }
    await setDoc(ref, updated, { merge: true });

    try {
      await sendEvent('dispute.updated', {
        id,
        bookingId: data.bookingId,
        status: updated.status,
        type: data.type,
        lastChange: 'healer_responded'
      }, { meta: { source: 'backend:disputeController' } });
    } catch (n8nErr) {
      console.warn('⚠️ Failed to emit dispute.updated (healer respond):', n8nErr?.message || n8nErr);
    }

    return res.json({ success: true, id, dispute: updated });
  } catch (err) {
    console.error('❌ Error recording response:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const isDisputeClosed = (status) => {
  const s = String(status || '').toLowerCase().trim();
  return s === 'resolved' || s.startsWith('resolved_') || s === 'denied' || s === 'closed';
};

// POST /api/disputes/:id/messages (append-only moderated dispute timeline)
const addMessage = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const id = req.params.id;
    const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const cleanEvidenceUrl = typeof req.body?.evidenceUrl === 'string' ? req.body.evidenceUrl.trim() : '';

    if (!rawText) {
      return res.status(400).json({ success: false, error: 'Message text is required.' });
    }
    if (rawText.length > 4000) {
      return res.status(400).json({ success: false, error: 'Message must be 4000 characters or fewer.' });
    }

    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Dispute not found.' });

    const data = snap.data() || {};
    if (isDisputeClosed(data.status)) {
      return res.status(400).json({
        success: false,
        error: 'This dispute is closed and no longer accepts new messages.',
      });
    }

    const authUid = req.authUser?.uid || null;
    const isAdmin = await isAuthorizedAdmin(req.authUser?.claims);
    const requestedRole = String(req.body?.senderRole || '').toLowerCase().trim();
    const preferAdmin = (req.body?.asAdmin === true || requestedRole === 'admin') && isAdmin;

    let senderRole = null;
    if (preferAdmin) {
      senderRole = 'admin';
    } else if (requestedRole === 'healer' && authUid && authUid === data.healerId) {
      senderRole = 'healer';
    } else if (requestedRole === 'seeker' && authUid && authUid === data.seekerId) {
      senderRole = 'seeker';
    } else if (authUid && authUid === data.seekerId) {
      senderRole = 'seeker';
    } else if (authUid && authUid === data.healerId) {
      senderRole = 'healer';
    } else if (isAdmin) {
      senderRole = 'admin';
    } else {
      return res.status(403).json({
        success: false,
        error: 'You are not authorized to post messages on this dispute.',
      });
    }

    const senderName =
      senderRole === 'seeker'
        ? (data.seekerName || req.authUser?.claims?.name || req.authUser?.email || 'Seeker')
        : senderRole === 'healer'
          ? (data.healerName || req.authUser?.claims?.name || req.authUser?.email || 'Healer')
          : (req.authUser?.claims?.name || 'Admin Support');

    const nowIso = new Date().toISOString();
    const messageItem = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      senderId: authUid,
      senderRole,
      senderName,
      text: rawText,
      evidenceUrl: cleanEvidenceUrl || null,
      createdAt: nowIso,
    };

    const nextMessages = [...(Array.isArray(data.messages) ? data.messages : []), messageItem];
    const nextStatus =
      senderRole === 'healer' && String(data.status || 'open').toLowerCase() === 'open'
        ? 'in_review'
        : (data.status || 'open');

    const updated = {
      ...data,
      messages: nextMessages,
      status: nextStatus,
      updatedAt: nowIso,
    };

    if (senderRole === 'healer') {
      updated.healerStatement = rawText;
    }

    if (cleanEvidenceUrl) {
      const evItem = {
        party: senderRole,
        type: 'url',
        url: cleanEvidenceUrl,
        label: `${senderName} Evidence`,
        createdAt: nowIso,
      };
      updated.evidence = [...(Array.isArray(data.evidence) ? data.evidence : []), evItem];
    }

    await setDoc(ref, updated, { merge: true });

    try {
      await sendEvent('dispute.updated', {
        id,
        bookingId: data.bookingId,
        status: updated.status,
        type: data.type,
        lastChange: 'message_added',
        senderRole,
      }, { meta: { source: 'backend:disputeController' } });
    } catch (n8nErr) {
      console.warn('⚠️ Failed to emit dispute.updated (message added):', n8nErr?.message || n8nErr);
    }

    return res.status(201).json({ success: true, id, message: messageItem, dispute: updated });
  } catch (err) {
    console.error('❌ Error adding dispute message:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// POST /api/disputes/:id/resolve (seeker, healer, or admin marks dispute as resolved)
const resolveDispute = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const id = req.params.id;
    const cleanNotes = typeof req.body?.notes === 'string' ? req.body.notes.trim() : '';

    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Dispute not found.' });

    const data = snap.data() || {};
    if (isDisputeClosed(data.status)) {
      return res.status(400).json({
        success: false,
        error: 'This dispute is already resolved or closed.',
      });
    }

    const authUid = req.authUser?.uid || null;
    const isAdmin = await isAuthorizedAdmin(req.authUser?.claims);
    const requestedRole = String(req.body?.resolvedByRole || req.body?.senderRole || '').toLowerCase().trim();
    const preferAdmin = (req.body?.asAdmin === true || requestedRole === 'admin') && isAdmin;

    let resolvedByRole = null;
    if (preferAdmin) {
      resolvedByRole = 'admin';
    } else if (requestedRole === 'healer' && authUid && authUid === data.healerId) {
      resolvedByRole = 'healer';
    } else if (requestedRole === 'seeker' && authUid && authUid === data.seekerId) {
      resolvedByRole = 'seeker';
    } else if (authUid && authUid === data.seekerId) {
      resolvedByRole = 'seeker';
    } else if (authUid && authUid === data.healerId) {
      resolvedByRole = 'healer';
    } else if (isAdmin) {
      resolvedByRole = 'admin';
    } else {
      return res.status(403).json({
        success: false,
        error: 'You are not authorized to resolve this dispute.',
      });
    }

    const resolvedByName =
      resolvedByRole === 'seeker'
        ? (data.seekerName || req.authUser?.claims?.name || req.authUser?.email || 'Seeker')
        : resolvedByRole === 'healer'
          ? (data.healerName || req.authUser?.claims?.name || req.authUser?.email || 'Healer')
          : (req.authUser?.claims?.name || 'Admin Support');

    const nowIso = new Date().toISOString();
    const resolutionMessage = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      senderId: authUid,
      senderRole: resolvedByRole,
      senderName: resolvedByName,
      text: cleanNotes ? `Marked dispute as resolved: ${cleanNotes}` : 'Marked dispute as resolved.',
      evidenceUrl: null,
      createdAt: nowIso,
    };

    const updated = {
      ...data,
      status: 'resolved',
      messages: [...(Array.isArray(data.messages) ? data.messages : []), resolutionMessage],
      resolution: {
        resolvedBy: authUid,
        resolvedByRole,
        resolvedByName,
        notes: cleanNotes || null,
        resolvedAt: nowIso,
      },
      decision: data.decision || {
        outcome: 'resolved',
        notes: cleanNotes || `Marked as resolved by ${resolvedByRole}`,
        decidedAt: nowIso,
        decidedBy: resolvedByName,
      },
      updatedAt: nowIso,
    };

    await setDoc(ref, updated, { merge: true });

    try {
      await sendEvent('dispute.resolved', {
        id,
        bookingId: data.bookingId,
        type: data.type,
        severity: data.severity,
        status: updated.status,
        resolvedByRole,
        decision: updated.decision,
      }, { meta: { source: 'backend:disputeController' } });
    } catch (n8nErr) {
      console.warn('⚠️ Failed to emit dispute.resolved:', n8nErr?.message || n8nErr);
    }

    return res.json({ success: true, id, dispute: updated });
  } catch (err) {
    console.error('❌ Error resolving dispute:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// POST /api/disputes/:id/decision (moderator)
const decide = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });
    const id = req.params.id;
    const { outcome, refundAmount = 0, creditAmount = 0, notes } = req.body || {};
    if (!outcome || !outcomeStatusMap[outcome]) return res.status(400).json({ success: false, error: 'Invalid or missing outcome' });
    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Not found' });
    const data = snap.data();
    const nowIso = new Date().toISOString();
    const status = outcomeStatusMap[outcome];
    const updated = {
      ...data,
      status,
      decision: { outcome, refundAmount, creditAmount, notes, decidedAt: nowIso },
      updatedAt: nowIso
    };
    await setDoc(ref, updated, { merge: true });

    try {
      const [resolvedSeekerName, resolvedHealerName] = await Promise.all([
        resolveProfileName(db, data.seekerId),
        resolveProfileName(db, data.healerId),
      ]);
      const seekerName = data.seekerName || resolvedSeekerName || null;
      const healerName = data.healerName || resolvedHealerName || null;
      await sendEvent('dispute.resolved', {
        id,
        bookingId: data.bookingId,
        type: data.type,
        status,
        decision: updated.decision,
        seekerName,
        healerName,
        seeker: { id: data.seekerId, email: data.seekerEmail },
        healer: { id: data.healerId, email: data.healerEmail }
      }, { meta: { source: 'backend:disputeController' } });
    } catch (n8nErr) {
      console.warn('⚠️ Failed to emit dispute.resolved:', n8nErr?.message || n8nErr);
    }

    return res.json({ success: true, id, dispute: updated });
  } catch (err) {
    console.error('❌ Error deciding dispute:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// POST /api/disputes/:id/notify-email (trigger webhook for email notification)
const notifyEmail = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });
    const id = req.params.id;
    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Not found' });
    const d = snap.data();

    const [resolvedSeekerName, resolvedHealerName] = await Promise.all([
      resolveProfileName(db, d.seekerId),
      resolveProfileName(db, d.healerId),
    ]);
    const seekerName = d.seekerName || resolvedSeekerName || null;
    const healerName = d.healerName || resolvedHealerName || null;
    const payload = {
      id,
      bookingId: d.bookingId,
      type: d.type,
      status: d.status,
      severity: d.severity,
      requestedAmount: d.requestedAmount,
      currency: d.currency,
      seekerName,
      healerName,
      seeker: { id: d.seekerId, email: d.seekerEmail },
      healer: { id: d.healerId, email: d.healerEmail },
      submittedAt: d.submittedAt,
      decision: d.decision || null
    };
    const result = await sendEvent('dispute.email', payload, { meta: { source: 'backend:disputeController' } });
    return res.json({ success: true, result });
  } catch (err) {
    console.error('❌ Error notifying email webhook:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// DELETE /api/disputes/:id
const deleteDispute = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });

    const id = req.params.id;
    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Dispute not found' });

    await deleteDoc(ref);
    return res.json({ success: true, id, deletedAt: new Date().toISOString() });
  } catch (err) {
    console.error('❌ Error deleting dispute:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

module.exports = {
  createDispute,
  getDispute,
  listDisputes,
  addEvidence,
  respond,
  addMessage,
  resolveDispute,
  decide,
  notifyEmail,
  deleteDispute
};