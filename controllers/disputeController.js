const { getDatabase } = require('../config/database');
const { getEmailTransporter } = require('../config/email');
const { sendEvent } = require('../utils/n8n');
const { isAuthorizedAdmin } = require('../middleware/requireAdmin');
const { detectRedFlags } = require('../utils/redFlagDetector');
const { recordRedFlagAlert } = require('./redFlagController');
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
    const annotatedMessages = Array.isArray(enriched.messages)
      ? enriched.messages.map((m) => {
          if (!m || m.senderRole === 'admin') return m;
          if (m.redFlagged && Array.isArray(m.redFlagCategories) && m.redFlagCategories.length > 0) {
            return m;
          }
          const detection = detectRedFlags(String(m.text || ''));
          if (!detection.flagged) return m;
          return {
            ...m,
            redFlagged: true,
            redFlagSeverity: m.redFlagSeverity || detection.severity,
            redFlagCategories:
              Array.isArray(m.redFlagCategories) && m.redFlagCategories.length > 0
                ? m.redFlagCategories
                : detection.categories,
          };
        })
      : [];

    const responseDispute = {
      ...enriched,
      messages: annotatedMessages,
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
    const respondDetection = cleanStatement ? detectRedFlags(cleanStatement) : { flagged: false };
    const respondMessage = cleanStatement
      ? {
          id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          senderId: req.authUser?.uid || data.healerId || null,
          senderRole: 'healer',
          senderName: data.healerName || 'Healer',
          text: cleanStatement,
          evidenceUrl: evidence?.url || null,
          ...(respondDetection.flagged
            ? {
                redFlagged: true,
                redFlagSeverity: respondDetection.severity,
                redFlagCategories: respondDetection.categories,
              }
            : {}),
          createdAt: nowIso,
        }
      : null;
    const nextMessages = respondMessage
      ? [...existingMessages, respondMessage]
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

    if (respondMessage && respondDetection.flagged) {
      try {
        await recordRedFlagAlert(db, {
          source: 'dispute_message',
          disputeId: id,
          bookingId: data.bookingId || id,
          messageId: respondMessage.id,
          text: cleanStatement,
          senderId: respondMessage.senderId || data.healerId || 'unknown',
          senderName: respondMessage.senderName,
          senderType: 'healer',
          receiverId: data.seekerId || null,
          receiverName: data.seekerName || null,
        });
      } catch (flagErr) {
        console.warn('⚠️ Failed to record dispute red-flag alert (respond):', flagErr?.message || flagErr);
      }
    }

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
    const shouldScanForRedFlags = senderRole === 'seeker' || senderRole === 'healer';
    const detection = shouldScanForRedFlags ? detectRedFlags(rawText) : { flagged: false };
    const messageItem = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      senderId: authUid,
      senderRole,
      senderName,
      text: rawText,
      evidenceUrl: cleanEvidenceUrl || null,
      ...(detection.flagged
        ? {
            redFlagged: true,
            redFlagSeverity: detection.severity,
            redFlagCategories: detection.categories,
          }
        : {}),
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

    if (shouldScanForRedFlags && detection.flagged) {
      try {
        await recordRedFlagAlert(db, {
          source: 'dispute_message',
          disputeId: id,
          bookingId: data.bookingId || id,
          messageId: messageItem.id,
          text: rawText,
          senderId: authUid || (senderRole === 'healer' ? data.healerId : data.seekerId) || 'unknown',
          senderName,
          senderType: senderRole,
          receiverId: senderRole === 'healer' ? (data.seekerId || null) : (data.healerId || null),
          receiverName: senderRole === 'healer' ? (data.seekerName || null) : (data.healerName || null),
        });
      } catch (flagErr) {
        console.warn('⚠️ Failed to record dispute red-flag alert (addMessage):', flagErr?.message || flagErr);
      }
    }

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

const escapeHtml = (str) =>
  String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const isValidEmail = (email) =>
  typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

async function resolvePartyEmail(db, userId, storedEmail, fallbackEmails = []) {
  if (isValidEmail(storedEmail)) return storedEmail.trim();
  for (const candidate of fallbackEmails) {
    if (isValidEmail(candidate)) return candidate.trim();
  }

  if (db && userId) {
    for (const colName of ['profiles', 'users']) {
      try {
        const snap = await getDoc(doc(db, colName, String(userId)));
        if (snap.exists()) {
          const p = snap.data() || {};
          const candidates = [
            p.email,
            p.contact_email,
            p.contactEmail,
            p.user_email,
            p.userEmail,
            p.healer_email,
            p.healerEmail,
            p.business_email,
          ];
          for (const c of candidates) {
            if (isValidEmail(c)) return c.trim();
          }
        }
      } catch (e) {
        console.warn(`⚠️ Failed to resolve ${colName} email for`, userId, e?.message || e);
      }
    }

    try {
      const { initAdmin } = require('../config/firebaseAdmin');
      const authUser = await initAdmin().auth().getUser(String(userId));
      if (isValidEmail(authUser?.email)) return authUser.email.trim();
    } catch (e) {
      console.warn('⚠️ Failed to resolve Firebase Auth email for', userId, e?.message || e);
    }
  }

  return null;
}

// POST /api/disputes/:id/notify-email (send email notification directly via SMTP + emit n8n event)
const notifyEmail = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) return res.status(500).json({ success: false, error: 'Database not initialized' });
    const id = req.params.id;
    const ref = doc(db, 'disputes', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return res.status(404).json({ success: false, error: 'Dispute not found' });
    const d = snap.data() || {};

    let bookingData = null;
    if (d.bookingId) {
      try {
        const bookingSnap = await getDoc(doc(db, 'bookings', String(d.bookingId)));
        if (bookingSnap.exists()) bookingData = bookingSnap.data() || {};
      } catch (bookingErr) {
        console.warn('⚠️ Could not load booking for dispute email lookup:', bookingErr?.message || bookingErr);
      }
    }

    let listingData = null;
    const listingId = d.listingId || bookingData?.listingId || bookingData?.listing_id;
    if (listingId) {
      try {
        const listingSnap = await getDoc(doc(db, 'listings', String(listingId)));
        if (listingSnap.exists()) listingData = listingSnap.data() || {};
      } catch (listingErr) {
        console.warn('⚠️ Could not load listing for dispute email lookup:', listingErr?.message || listingErr);
      }
    }

    const effectiveSeekerId = d.seekerId || bookingData?.seekerId || bookingData?.seeker_id || null;
    const effectiveHealerId = d.healerId || bookingData?.healerId || bookingData?.healer_id || listingData?.healerId || listingData?.userId || null;

    const [resolvedSeekerName, resolvedHealerName, seekerEmail, healerEmail] = await Promise.all([
      resolveProfileName(db, effectiveSeekerId),
      resolveProfileName(db, effectiveHealerId),
      resolvePartyEmail(db, effectiveSeekerId, d.seekerEmail, [
        bookingData?.seekerEmail,
        bookingData?.seeker_email,
        bookingData?.customerEmail,
      ]),
      resolvePartyEmail(db, effectiveHealerId, d.healerEmail, [
        bookingData?.healerEmail,
        bookingData?.healer_email,
        listingData?.healerEmail,
        listingData?.contactEmail,
        listingData?.hostEmail,
        listingData?.email,
      ]),
    ]);

    const seekerName = d.seekerName || resolvedSeekerName || 'Seeker';
    const healerName = d.healerName || resolvedHealerName || 'Healer';

    // Backfill resolved emails on the dispute doc if missing
    const emailBackfill = {};
    if (!d.seekerEmail && seekerEmail) emailBackfill.seekerEmail = seekerEmail;
    if (!d.healerEmail && healerEmail) emailBackfill.healerEmail = healerEmail;
    if (Object.keys(emailBackfill).length > 0) {
      try {
        await updateDoc(ref, emailBackfill);
      } catch (backfillErr) {
        console.warn('⚠️ Failed to backfill dispute emails:', backfillErr?.message || backfillErr);
      }
    }

    const recipients = [];
    const missingParties = [];
    if (seekerEmail) {
      recipients.push({ role: 'seeker', email: seekerEmail, name: seekerName });
    } else {
      missingParties.push('seeker');
    }
    if (healerEmail) {
      recipients.push({ role: 'healer', email: healerEmail, name: healerName });
    } else {
      missingParties.push('healer');
    }

    if (recipients.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No valid email addresses were found for the seeker or healer on this dispute.',
      });
    }

    const transporter = getEmailTransporter();
    const fromEmail = process.env.EMAIL_USER;
    if (!transporter || !fromEmail) {
      return res.status(503).json({
        success: false,
        error: 'Email service is not configured on the server (missing EMAIL_USER / transporter).',
      });
    }

    const statusLabels = {
      open: 'Open',
      in_review: 'In Review',
      awaiting_evidence: 'Awaiting Evidence',
      resolved: 'Resolved',
      resolved_refunded: 'Resolved (Refunded)',
      resolved_partial_refund: 'Resolved (Partial Refund)',
      resolved_credit: 'Resolved (Platform Credit)',
      denied: 'Denied',
    };
    const statusLabel = statusLabels[d.status] || String(d.status || 'Open').replace(/_/g, ' ');
    const bookingRef = d.bookingId ? `#${String(d.bookingId)}` : 'N/A';
    const seekerAppUrl = (
      process.env.SEEKER_APP_URL || 'https://seekers.ultrahealers.com'
    ).replace(/\/+$/, '');
    const healerAppUrl = (
      process.env.HEALER_APP_URL || 'https://healers.ultrahealers.com'
    ).replace(/\/+$/, '');
    const isRetreatBooking = Boolean(
      bookingData?.bookingType === 'retreat' ||
      bookingData?.type === 'retreat' ||
      bookingData?.retreatId ||
      d.retreatId
    );

    const decisionNote = d.decision?.notes ? String(d.decision.notes).trim() : '';
    const latestMessage = Array.isArray(d.messages) && d.messages.length > 0
      ? d.messages[d.messages.length - 1]
      : null;

    const sentTo = [];
    const failed = [];

    for (const recipient of recipients) {
      const actionUrl = recipient.role === 'healer'
        ? `${healerAppUrl}/disputes/${encodeURIComponent(id)}`
        : d.bookingId
          ? `${seekerAppUrl}/${isRetreatBooking ? 'retreats/bookings' : 'bookings'}/${encodeURIComponent(String(d.bookingId))}`
          : `${seekerAppUrl}/bookings`;

      const greetingPlain = `Hi ${recipient.name},`;
      const subject = `UltraHealers Dispute Update (${statusLabel}) - Booking ${bookingRef}`;

      const extraBlockHtml = decisionNote
        ? `<div style="margin: 16px 0; padding: 14px 16px; background: #f8fafc; border-left: 4px solid #01A3B4; border-radius: 6px; color: #334155; font-size: 14px; line-height: 1.6;"><strong>Resolution Note:</strong><br/>${escapeHtml(decisionNote).replace(/\n/g, '<br/>')}</div>`
        : latestMessage?.text
          ? `<div style="margin: 16px 0; padding: 14px 16px; background: #f8fafc; border-left: 4px solid #01A3B4; border-radius: 6px; color: #334155; font-size: 14px; line-height: 1.6;"><strong>Latest Update (${escapeHtml(latestMessage.senderName || latestMessage.senderRole || 'Support')}):</strong><br/>${escapeHtml(String(latestMessage.text).slice(0, 600)).replace(/\n/g, '<br/>')}</div>`
          : '';

      const extraBlockText = decisionNote
        ? `\nResolution Note:\n${decisionNote}\n`
        : latestMessage?.text
          ? `\nLatest Update (${latestMessage.senderName || latestMessage.senderRole || 'Support'}):\n${String(latestMessage.text).slice(0, 600)}\n`
          : '';

      const html = `
        <div style="font-family: Arial, Helvetica, sans-serif; max-width: 580px; margin: 0 auto; padding: 24px; color: #1e293b;">
          <h2 style="margin: 0 0 14px; color: #0f172a; font-size: 20px;">Dispute Case Update</h2>
          <p style="margin: 0 0 14px; color: #334155; line-height: 1.6;">${escapeHtml(greetingPlain)}</p>
          <p style="margin: 0 0 14px; color: #334155; line-height: 1.6;">
            There is an update regarding dispute case <strong>#${escapeHtml(id)}</strong> for booking <strong>${escapeHtml(bookingRef)}</strong>.
          </p>
          <p style="margin: 0 0 14px; color: #334155; line-height: 1.6;">
            <strong>Current Status:</strong> <span style="color: #01A3B4; font-weight: 600;">${escapeHtml(statusLabel)}</span>
          </p>
          ${extraBlockHtml}
          <p style="margin: 22px 0;">
            <a href="${escapeHtml(actionUrl)}" style="display: inline-block; background-color: #01A3B4; color: #ffffff; text-decoration: none; padding: 12px 22px; border-radius: 8px; font-weight: 600; font-size: 14px;">
              View Dispute Details
            </a>
          </p>
          <p style="margin: 18px 0 0; color: #64748b; font-size: 13px;">
            Warm regards,<br/>UltraHealers Support Team
          </p>
        </div>
      `;

      const text = `${greetingPlain}\n\nThere is an update regarding dispute case #${id} for booking ${bookingRef}.\nCurrent Status: ${statusLabel}\n${extraBlockText}\nView Dispute Details: ${actionUrl}\n\nWarm regards,\nUltraHealers Support Team`;

      try {
        await transporter.sendMail({
          from: `UltraHealers <${fromEmail}>`,
          replyTo: fromEmail,
          to: recipient.email,
          subject,
          text,
          html,
        });
        sentTo.push({ role: recipient.role, email: recipient.email });
      } catch (mailErr) {
        console.error(`❌ Failed to send dispute email to ${recipient.role} (${recipient.email}):`, mailErr);
        failed.push({ role: recipient.role, email: recipient.email, error: mailErr?.message || 'Send failed' });
      }
    }

    // Best-effort n8n event for any external automation/logging
    try {
      await sendEvent('dispute.email', {
        id,
        bookingId: d.bookingId,
        type: d.type,
        status: d.status,
        severity: d.severity,
        requestedAmount: d.requestedAmount,
        currency: d.currency,
        seekerName,
        healerName,
        seeker: { id: d.seekerId, email: seekerEmail },
        healer: { id: d.healerId, email: healerEmail },
        submittedAt: d.submittedAt,
        decision: d.decision || null,
      }, { meta: { source: 'backend:disputeController' } });
    } catch (n8nErr) {
      console.warn('⚠️ Failed to emit dispute.email webhook:', n8nErr?.message || n8nErr);
    }

    if (sentTo.length === 0) {
      return res.status(502).json({
        success: false,
        error: failed[0]?.error || 'Failed to deliver dispute notification emails.',
        failed,
      });
    }

    const missingNote = missingParties.length > 0
      ? ` (No email found for: ${missingParties.join(', ')})`
      : '';

    return res.json({
      success: true,
      sentTo,
      failed,
      missingParties,
      message: `Email notification sent to ${sentTo.map((r) => `${r.role} (${r.email})`).join(' and ')}.${missingNote}`,
    });
  } catch (err) {
    console.error('❌ Error sending dispute email notification:', err);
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