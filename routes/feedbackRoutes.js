const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  submitFeedback,
  listFeedback,
  getFeedbackSummary,
  updateFeedback,
  deleteFeedback,
  sendFeedbackPromptEmail,
} = require('../controllers/feedbackController');

const router = express.Router();

router.post('/', submitFeedback);
router.get('/summary', requireAdmin, getFeedbackSummary);
router.get('/', requireAdmin, listFeedback);
router.patch('/:id', requireAdmin, updateFeedback);
router.delete('/:id', requireAdmin, deleteFeedback);
router.post('/send-prompt', requireAdmin, sendFeedbackPromptEmail);

module.exports = router;
