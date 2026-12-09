const express = require('express');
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

router.get('/retreats', listAdminRetreats);
router.get('/retreats/:id', getAdminRetreatById);
router.patch('/retreats/:id/status', updateAdminRetreatStatus);
router.patch('/retreats/:id/approve', approveAdminRetreat);
router.patch('/retreats/:id', updateAdminRetreatFields);
router.post('/retreats/:id/message-all', messageAllRetreatSeekers);
router.delete('/retreats/:id', deleteAdminRetreat);
router.patch('/retreats/:id/restore', restoreAdminRetreat);
router.delete('/retreats/:id/permanent', permanentDeleteAdminRetreat);

module.exports = router;
