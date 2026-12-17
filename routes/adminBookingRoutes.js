const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  listAdminBookings,
  getAdminBookingDetail,
  updateAdminBookingFlags,
  deleteAdminBooking,
} = require('../controllers/adminBookingsController');

const router = express.Router();

router.get('/admin/bookings', requireAdmin, listAdminBookings);
router.get('/admin/bookings/:id', requireAdmin, getAdminBookingDetail);
router.patch('/admin/bookings/:id/status', requireAdmin, updateAdminBookingFlags);
router.delete('/admin/bookings/:id', requireAdmin, deleteAdminBooking);

module.exports = router;
