'use strict';
const express = require('express');
const router  = express.Router();
const { protect } = require('../middleware/auth');
const { createReport, myReports } = require('../controllers/supportController');

router.post('/report',  protect, createReport);
router.get('/reports',  protect, myReports);

module.exports = router;
