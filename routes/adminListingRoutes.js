const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  listAdminListings,
  getAdminListingDetail,
  updateAdminListingStatus,
  deleteAdminListing,
  restoreAdminListing,
} = require('../controllers/adminListingsController');

const router = express.Router();

router.get('/listings', requireAdmin, listAdminListings);
router.get('/listings/:id', requireAdmin, getAdminListingDetail);
router.patch('/listings/:id/status', requireAdmin, updateAdminListingStatus);
router.delete('/listings/:id', requireAdmin, deleteAdminListing);
router.patch('/listings/:id/restore', requireAdmin, restoreAdminListing);

module.exports = router;
