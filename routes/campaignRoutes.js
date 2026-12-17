const express = require('express');
const { requireAdmin } = require('../middleware/requireAdmin');
const {
  listCampaigns,
  getCampaignById,
  createCampaign,
  updateCampaign,
  deleteCampaign,
  previewAudience,
  searchCampaignUsers,
  sendCampaignNow,
  sendCampaignTestEmail,
  trackCampaignOpen,
  listTemplates,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  listUnsubscribes,
  resubscribeUser,
  processUnsubscribe,
  uploadCampaignImage,
} = require('../controllers/campaignController');

const router = express.Router();

// Public campaign endpoints (tracking pixel & one-click unsubscribe)
router.get('/campaigns/track/open/:id', trackCampaignOpen);
router.post('/campaigns/unsubscribe', processUnsubscribe);

// Admin templates endpoints (must come before /admin/campaigns/:id)
router.get('/admin/campaigns/templates', requireAdmin, listTemplates);
router.post('/admin/campaigns/templates', requireAdmin, createTemplate);
router.put('/admin/campaigns/templates/:id', requireAdmin, updateTemplate);
router.delete('/admin/campaigns/templates/:id', requireAdmin, deleteTemplate);

// Admin unsubscribes endpoints (must come before /admin/campaigns/:id)
router.get('/admin/campaigns/unsubscribes', requireAdmin, listUnsubscribes);
router.delete('/admin/campaigns/unsubscribes/:id', requireAdmin, resubscribeUser);

// Admin audience preview, user search & image upload
router.post('/admin/campaigns/audience-preview', requireAdmin, previewAudience);
router.get('/admin/campaigns/users/search', requireAdmin, searchCampaignUsers);
router.post('/admin/campaigns/upload-image', requireAdmin, uploadCampaignImage);

// Admin campaigns CRUD & sending
router.get('/admin/campaigns', requireAdmin, listCampaigns);
router.post('/admin/campaigns', requireAdmin, createCampaign);
router.get('/admin/campaigns/:id', requireAdmin, getCampaignById);
router.put('/admin/campaigns/:id', requireAdmin, updateCampaign);
router.delete('/admin/campaigns/:id', requireAdmin, deleteCampaign);
router.post('/admin/campaigns/:id/send', requireAdmin, sendCampaignNow);
router.post('/admin/campaigns/:id/test', requireAdmin, sendCampaignTestEmail);

module.exports = router;
