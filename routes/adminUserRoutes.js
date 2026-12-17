const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  listHealers,
  listSeekers,
  getHealerDetail,
  getSeekerDetail,
  updateUserSuspension,
  updateUserSoftDelete,
  updateUserVerification,
  permanentDeleteUser,
  listAuthUsers,
} = require('../controllers/adminUsersController');

const router = express.Router();

router.get('/users/auth-list', requireAdmin, listAuthUsers);
router.get('/users/healers', requireAdmin, listHealers);
router.get('/users/healers/:id', requireAdmin, getHealerDetail);
router.patch('/users/healers/:id/suspension', requireAdmin, updateUserSuspension('healer'));
router.patch('/users/healers/:id/soft-delete', requireAdmin, updateUserSoftDelete('healer'));
router.patch('/users/healers/:id/verification', requireAdmin, updateUserVerification('healer'));
router.delete('/users/healers/:id/permanent', requireAdmin, permanentDeleteUser('healer'));
router.get('/users/seekers', requireAdmin, listSeekers);
router.get('/users/seekers/:id', requireAdmin, getSeekerDetail);
router.patch('/users/seekers/:id/suspension', requireAdmin, updateUserSuspension('seeker'));
router.patch('/users/seekers/:id/soft-delete', requireAdmin, updateUserSoftDelete('seeker'));
router.patch('/users/seekers/:id/verification', requireAdmin, updateUserVerification('seeker'));
router.delete('/users/seekers/:id/permanent', requireAdmin, permanentDeleteUser('seeker'));

module.exports = router;
