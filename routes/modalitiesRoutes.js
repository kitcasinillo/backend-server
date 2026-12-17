const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/requireAdmin');

const { getAllModalities, createModality, updateModality, deleteModality } = require('../controllers/modalitiesController');

// Public route to fetch active modalities
router.get('/modalities', getAllModalities);

// Admin routes to manage modalities
router.post('/modalities', requireAdmin, createModality);
router.put('/modalities/:id', requireAdmin, updateModality);
router.delete('/modalities/:id', requireAdmin, deleteModality);

module.exports = router;