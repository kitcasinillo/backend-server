const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  listAdminRetreats,
  getAdminRetreatById,
  updateAdminRetreatStatus,
  approveAdminRetreat,
  updateAdminRetreatFields,
  messageAllRetreatSeekers,
  deleteAdminRetreat,
  restoreAdminRetreat,
  permanentDeleteAdminRetreat,
} = require('../controllers/adminRetreatsController');

const router = express.Router();

router.get('/retreats', requireAdmin, listAdminRetreats);
router.get('/retreats/:id', requireAdmin, getAdminRetreatById);
router.patch('/retreats/:id/status', requireAdmin, updateAdminRetreatStatus);
router.patch('/retreats/:id/approve', requireAdmin, approveAdminRetreat);
router.patch('/retreats/:id', requireAdmin, updateAdminRetreatFields);
router.post('/retreats/:id/message-all', requireAdmin, messageAllRetreatSeekers);
router.delete('/retreats/:id', requireAdmin, deleteAdminRetreat);
router.patch('/retreats/:id/restore', requireAdmin, restoreAdminRetreat);
router.delete('/retreats/:id/permanent', requireAdmin, permanentDeleteAdminRetreat);

module.exports = router;
