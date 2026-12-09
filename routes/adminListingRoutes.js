const express = require('express');
const {
  listAdminListings,
  getAdminListingDetail,
  updateAdminListingStatus,
  deleteAdminListing,
  restoreAdminListing,
} = require('../controllers/adminListingsController');

const router = express.Router();

router.get('/listings', listAdminListings);
router.get('/listings/:id', getAdminListingDetail);
router.patch('/listings/:id/status', updateAdminListingStatus);
router.delete('/listings/:id', deleteAdminListing);
router.patch('/listings/:id/restore', restoreAdminListing);

module.exports = router;
