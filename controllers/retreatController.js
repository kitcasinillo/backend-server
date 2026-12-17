const { getDatabase } = require('../config/database')
const { initAdmin, admin } = require('../config/firebaseAdmin')
const { collection, getDocs, query, where, doc, getDoc } = require('firebase/firestore')
const { isHealerProfileVerified } = require('../utils/healerVerification')

// Collection name used by healer/seeker apps
const RETREAT_LISTINGS_COLLECTION = 'retreat_listings'
const PROFILES_COLLECTION = 'profiles'

function isHealerRestricted(d = {}) {
  const hasHealerScopedState =
    d.healer_status !== undefined || d.healer_suspended !== undefined || d.healer_deleted !== undefined
  if (hasHealerScopedState) {
    const hs = String(d.healer_status || '').toLowerCase()
    return (
      hs === 'deleted' ||
      hs === 'permanently_deleted' ||
      hs === 'suspended' ||
      hs === 'blocked' ||
      hs === 'inactive' ||
      d.healer_deleted === true ||
      d.healer_suspended === true
    )
  }
  const st = String(d.status || d.account_status || '').toLowerCase()
  return (
    st === 'deleted' ||
    st === 'suspended' ||
    st === 'blocked' ||
    st === 'inactive' ||
    d.is_deleted === true ||
    d.deleted === true ||
    d.is_suspended === true ||
    d.suspended === true ||
    d.disabled === true ||
    d.is_disabled === true
  )
}

async function isHostEligibleForPublicRetreat(healerId, adminDb = null) {
  if (!healerId) return true
  try {
    let profileData = null
    if (adminDb) {
      const snap = await adminDb.collection(PROFILES_COLLECTION).doc(healerId).get()
      if (!snap.exists) return false
      profileData = snap.data() || {}
    } else {
      const db = getDatabase()
      if (!db) return true
      const snap = await getDoc(doc(db, PROFILES_COLLECTION, healerId))
      if (!snap.exists()) return false
      profileData = snap.data() || {}
    }
    if (isHealerRestricted(profileData)) return false
    if (!isHealerProfileVerified(profileData)) return false
    return true
  } catch (err) {
    console.warn('⚠️ Failed to check retreat host eligibility:', err?.message || err)
    return false
  }
}

function mapListingToPublic(item) {
  // Map Firestore retreat listing to retreats-app model
  return {
    id: item.id,
    title: item.title,
    location: item.location,
    startDate: item.startDate,
    endDate: item.endDate,
    price: Number(item.pricePerPerson || item.price || 0),
    currency: item.currency || 'USD',
    imageUrl: item.coverImageUrl || (Array.isArray(item.images) && item.images[0]) || 'https://images.unsplash.com/photo-1519681393784-3cef4a71b1b4?q=80&w=1200&auto=format&fit=crop',
    shortDescription: item.description || item.shortDescription || '',
    longDescription: item.detailedDescription || item.longDescription || item.description || '',
    hostName: item.healerName || item.hostName || 'Hosted Retreat',
    hostEmail: item.contactEmail || item.hostEmail || '',
    capacity: Number(item.maxParticipants || item.capacity || 0),
    bookingPerks: Array.isArray(item.bookingPerks) ? item.bookingPerks : []
  }
}

exports.getActiveRetreats = async (req, res) => {
  try {
    // Prefer Admin SDK if available (bypasses client security rules)
    let rawItems = []
    let adminDb = null
    try {
      const adm = initAdmin()
      adminDb = adm.firestore()
      const snapshot = await adminDb
        .collection(RETREAT_LISTINGS_COLLECTION)
        .where('status', '==', 'active')
        .get()
      rawItems = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
    } catch (adminErr) {
      adminDb = null
      // Fallback to client SDK
      const db = getDatabase()
      if (!db) {
        console.error('Firestore not initialized')
        return res.status(500).json({ success: false, error: 'Database not initialized' })
      }
      const listingsRef = collection(db, RETREAT_LISTINGS_COLLECTION)
      const q = query(listingsRef, where('status', '==', 'active'))
      const snapshot = await getDocs(q)
      rawItems = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
    }

    const activeItems = rawItems.filter(item => item.disabled_by_account_status !== true)
    const uniqueHostIds = Array.from(new Set(activeItems.map(i => i.healerId || i.hostId || i.userId).filter(Boolean)))
    const hostEligibility = new Map()
    await Promise.all(
      uniqueHostIds.map(async (hid) => {
        hostEligibility.set(hid, await isHostEligibleForPublicRetreat(hid, adminDb))
      })
    )

    const retreats = activeItems
      .filter((item) => {
        const hid = item.healerId || item.hostId || item.userId
        return !hid || hostEligibility.get(hid) === true
      })
      .map(mapListingToPublic)

    res.json({ success: true, retreats })
  } catch (err) {
    console.error('Error fetching retreats:', err)
    res.status(500).json({ success: false, error: err?.message || 'Failed to fetch retreats' })
  }
}

exports.getRetreatById = async (req, res) => {
  try {
    const { id } = req.params
    let retreat
    try {
      const adm = initAdmin()
      const adminDb = adm.firestore()
      const docRef = adminDb.collection(RETREAT_LISTINGS_COLLECTION).doc(id)
      const docSnap = await docRef.get()
      if (!docSnap.exists) {
        return res.status(404).json({ success: false, error: 'Retreat not found' })
      }
      const retreatData = docSnap.data() || {}
      if (String(retreatData.status || '').toLowerCase() !== 'active' || retreatData.disabled_by_account_status === true) {
        return res.status(404).json({ success: false, error: 'Retreat is currently unavailable' })
      }
      const hostId = retreatData.healerId || retreatData.hostId || retreatData.userId
      if (hostId && !(await isHostEligibleForPublicRetreat(hostId, adminDb))) {
        return res.status(404).json({ success: false, error: 'Retreat is currently unavailable' })
      }
      retreat = mapListingToPublic({ id: docSnap.id, ...retreatData })
    } catch (adminErr) {
      const db = getDatabase()
      if (!db) {
        console.error('Firestore not initialized')
        return res.status(500).json({ success: false, error: 'Database not initialized' })
      }
      const docRef = doc(db, RETREAT_LISTINGS_COLLECTION, id)
      const docSnap = await getDoc(docRef)
      if (!docSnap.exists()) {
        return res.status(404).json({ success: false, error: 'Retreat not found' })
      }
      const retreatData = docSnap.data() || {}
      if (String(retreatData.status || '').toLowerCase() !== 'active' || retreatData.disabled_by_account_status === true) {
        return res.status(404).json({ success: false, error: 'Retreat is currently unavailable' })
      }
      const hostId = retreatData.healerId || retreatData.hostId || retreatData.userId
      if (hostId && !(await isHostEligibleForPublicRetreat(hostId, null))) {
        return res.status(404).json({ success: false, error: 'Retreat is currently unavailable' })
      }
      retreat = mapListingToPublic({ id: docSnap.id, ...retreatData })
    }
    res.json({ success: true, retreat })
  } catch (err) {
    console.error('Error fetching retreat by id:', err)
    res.status(500).json({ success: false, error: err?.message || 'Failed to fetch retreat' })
  }
}