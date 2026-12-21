const { getDatabase } = require('../config/database');
const { collection, getDocs, query, limit, where } = require('firebase/firestore');
const { hasRole } = require('../utils/profileRoles');
const { isHealerProfileVerified } = require('../utils/healerVerification');

const DEFAULT_HEALER_AVATAR = '/default-healer-avatar.svg';
const LEGACY_PLACEHOLDER_AVATAR_ID = 'photo-1559839734-2b71ea197ec2';

const resolveHealerPhoto = (...candidates) => {
  for (const candidate of candidates) {
    const url = typeof candidate === 'string' ? candidate.trim() : '';
    if (url && !url.includes(LEGACY_PLACEHOLDER_AVATAR_ID)) {
      return url;
    }
  }
  return DEFAULT_HEALER_AVATAR;
};

// Map Firestore healer profile to search result shape expected by seeker app
const mapHealerToSearchResult = (doc) => {
  const d = doc.data();
  const firstName = d.first_name || '';
  const lastName = d.last_name || '';
  const name = `${firstName} ${lastName}`.trim() || d.display_name || 'Healer';
  return {
    id: doc.id,
    name,
    photo: resolveHealerPhoto(d.profile_picture, d.avatar_url),
    modalities: Array.isArray(d.modalities) ? d.modalities : [],
    rating: d.rating || 4.5,
    price: (d.pricing && d.pricing.session) ? d.pricing.session : 120,
    currency: (d.pricing && d.pricing.currency) ? d.pricing.currency : 'USD',
    languages: Array.isArray(d.languages) ? d.languages : ['English'],
    gender: d.gender || 'Not Specified'
  };
};

const modalityLabelMap = {
  'reiki': ['reiki'],
  'acupuncture': ['acupuncture'],
  'massage': ['therapeutic massage', 'massage'],
  'craniosacral': ['craniosacral therapy', 'craniosacral'],
  'sound': ['sound healing', 'sound'],
  'crystal': ['crystal therapy', 'crystal healing', 'crystal'],
  'herbal': ['herbal medicine', 'herbal'],
  'meditation': ['meditation', 'mindfulness'],
  'hypnotherapy': ['hypnotherapy'],
  'psychotherapy': ['psychotherapy'],
  'yoga': ['yoga therapy', 'yoga'],
  'open-to-anything': ['any']
};

const normalizeModalities = (mods = []) => {
  if (!Array.isArray(mods)) return [];
  const expanded = [];
  for (const m of mods) {
    const mapped = modalityLabelMap[m] || [m];
    for (const val of mapped) {
      expanded.push(val);
    }
  }
  const lowered = expanded.map((x) => String(x).toLowerCase().trim());
  return Array.from(new Set(lowered));
};

const isProfileRestricted = (d = {}) => {
  const hasHealerScopedState =
    d.healer_status !== undefined ||
    d.healer_suspended !== undefined ||
    d.healer_deleted !== undefined ||
    d.healer_permanently_deleted !== undefined;
  if (hasHealerScopedState) {
    const hs = String(d.healer_status || '').toLowerCase();
    return (
      hs === 'deleted' ||
      hs === 'permanently_deleted' ||
      hs === 'suspended' ||
      hs === 'blocked' ||
      hs === 'inactive' ||
      d.healer_deleted === true ||
      d.healer_permanently_deleted === true ||
      d.healer_suspended === true
    );
  }
  const status = String(d.status || d.account_status || '').toLowerCase();
  return (
    status === 'deleted' ||
    status === 'permanently_deleted' ||
    status === 'suspended' ||
    status === 'blocked' ||
    status === 'inactive' ||
    d.is_deleted === true ||
    d.deleted === true ||
    d.is_suspended === true ||
    d.suspended === true ||
    d.disabled === true ||
    d.is_disabled === true
  );
};

const isHealerOnboardingDone = (d = {}) => {
  if (d.healer_onboarding_complete === false) return false;
  return d.healer_onboarding_complete === true || d.onboarding_complete === true;
};

// POST /api/healers/search
const searchHealers = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) {
      return res.status(500).json({ success: false, error: 'Database not initialized' });
    }

    const params = req.body || {};
    const [snapshot, activeListingsSnap, activeRetreatsSnap] = await Promise.all([
      getDocs(query(collection(db, 'profiles'), limit(150))),
      getDocs(query(collection(db, 'listings'), where('status', '==', 'active'))),
      getDocs(query(collection(db, 'retreat_listings'), where('status', '==', 'active'))),
    ]);

    const bookableHealerIds = new Set();
    for (const docSnap of [...activeListingsSnap.docs, ...activeRetreatsSnap.docs]) {
      const data = docSnap.data() || {};
      if (data.is_deleted === true || data.disabled_by_account_status === true) continue;
      const healerId = data.healerId || data.hostId || data.userId;
      if (healerId) bookableHealerIds.add(String(healerId));
    }

    const requestedMods = normalizeModalities(params.modalities || []);

    const activeHealerDocs = snapshot.docs.filter((doc) => {
      try {
        const d = doc.data() || {};
        if (!hasRole(d, 'healer')) {
          return false;
        }
        if (isProfileRestricted(d)) {
          return false;
        }
        if (!isHealerOnboardingDone(d)) {
          return false;
        }
        if (!isHealerProfileVerified(d)) {
          return false;
        }
        if (!bookableHealerIds.has(doc.id)) {
          return false;
        }
        return true;
      } catch (e) {
        return false;
      }
    });

    let filtered = activeHealerDocs.filter((doc) => {
      try {
        const d = doc.data() || {};
        if (!Array.isArray(params.modalities) || params.modalities.length === 0 || params.modalities.includes('open-to-anything')) {
          return true;
        }
        const profileMods = Array.isArray(d.modalities) ? d.modalities.map((m) => String(m).toLowerCase()) : [];
        const matchesAny = profileMods.some((pm) => requestedMods.some((rm) => pm.includes(rm)));
        return matchesAny;
      } catch (e) {
        console.warn('Skipping doc due to filter error:', e?.message || e);
        return false;
      }
    });

    if (filtered.length === 0) {
      filtered = activeHealerDocs;
    }

    const results = filtered.map(mapHealerToSearchResult);
    results.sort((a, b) => (b.rating || 0) - (a.rating || 0));

    return res.json({ success: true, results });
  } catch (error) {
    console.error('❌ Error searching healers:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const isHealerDeleted = (d = {}) => {
  const hasHealerScopedState =
    d.healer_status !== undefined ||
    d.healer_deleted !== undefined ||
    d.healer_permanently_deleted !== undefined;
  if (hasHealerScopedState) {
    const hs = String(d.healer_status || '').toLowerCase().trim();
    return (
      hs === 'deleted' ||
      hs === 'permanently_deleted' ||
      d.healer_deleted === true ||
      d.healer_permanently_deleted === true
    );
  }
  const status = String(d.status || d.account_status || '').toLowerCase().trim();
  return (
    status === 'deleted' ||
    status === 'permanently_deleted' ||
    d.is_deleted === true ||
    d.deleted === true
  );
};

// GET /api/healers/admin-search
const adminSearchHealers = async (req, res) => {
  try {
    const db = getDatabase();
    if (!db) {
      return res.status(500).json({ success: false, error: 'Database not initialized' });
    }

    const search = String(req.query.q || '').toLowerCase().trim();
    const snapshot = await getDocs(query(collection(db, 'profiles'), limit(150)));

    const results = snapshot.docs
      .map((doc) => {
        const d = doc.data() || {};
        if (!hasRole(d, 'healer')) {
          return null;
        }

        const firstName = d.first_name || '';
        const lastName = d.last_name || '';
        const name = `${firstName} ${lastName}`.trim() || d.display_name || d.name || 'Healer';
        const email = d.email || d.contact_email || '';
        const rawStripeStatus = String(d.stripe_connect_status || (d.stripe_account_id ? 'active' : 'pending')).toLowerCase();
        const stripeStatus = rawStripeStatus === 'active' || rawStripeStatus === 'restricted' ? rawStripeStatus : 'pending';
        const deleted = isHealerDeleted(d);
        const restricted = isProfileRestricted(d);
        const accountStatus = deleted ? 'deleted' : (restricted ? 'suspended' : 'active');

        return {
          id: doc.id,
          name,
          email,
          stripeStatus,
          stripeAccountId: d.stripe_account_id || '',
          isDeleted: deleted,
          accountStatus,
        };
      })
      .filter(Boolean)
      .filter((item) => {
        if (!search) return true;
        return [item.name, item.email, item.id, item.stripeAccountId]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(search));
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    return res.json({ success: true, results });
  } catch (error) {
    console.error('❌ Error admin-searching healers:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

module.exports = { searchHealers, adminSearchHealers };
