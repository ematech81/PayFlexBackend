'use strict';

const express     = require('express');
const router      = express.Router();
const { protect } = require('../middleware/auth');
const idempotency = require('../middleware/idempotency');
const verifyPin   = require('../middleware/verifyPin');
const {
  getPrices,
  validateName,
  registerBusinessName,
  getRegistrationStatus,
  resubmitRegistration,
  downloadCertificate,
  downloadStatusReport,
  searchBusiness,
  getHistory,
  registerLLC,
  handleWebhook,
  checkCompliance,
  validatePayload,
  devForceApprove,
} = require('../controllers/cacController');

// ── Webhook (no auth — raw body set in server.js before express.json()) ───────
router.post('/webhook', handleWebhook);

// ── Public (auth only) ────────────────────────────────────────────────────────
router.get('/prices',         protect, getPrices);
router.post('/validate-name', protect, validateName);
router.post('/compliance',    protect, idempotency(), checkCompliance);
router.post('/validate',      protect, validatePayload);
router.get('/history',        protect, getHistory);

// ── Registration ──────────────────────────────────────────────────────────────
router.post('/register/business-name', protect, idempotency(), verifyPin, registerBusinessName);
router.post('/register/llc',           protect, registerLLC);

// ── Dev / sandbox helpers (blocked in production by the handler itself) ───────
router.post('/dev/force-approve/:transactionRef', protect, devForceApprove);

// ── Per-registration actions ──────────────────────────────────────────────────
router.get('/registration/:transactionRef',                         protect, getRegistrationStatus);
router.post('/registration/:transactionRef/resubmit',              protect, resubmitRegistration);
router.post('/registration/:transactionRef/certificate',    protect, downloadCertificate);
router.post('/registration/:transactionRef/status-report', protect, downloadStatusReport);

// ── Business validation / search ──────────────────────────────────────────────
router.post('/search', protect, idempotency(), verifyPin, searchBusiness);

// ── LLC Registration (Steps 1–6) ──────────────────────────────────────────────
const {
  nameReservation,
  generateMemoObjects,
  analyseMemoObjects,
  createCompany,
  registerShares,
  registerAffiliate,
  getLlcSession,
  getLlcHistory,
  registerPsc,
  submitRegistration,
  getVasCategories,
  getVasNatureOfBusiness,
  getRegistrationStatus: getLlcRegistrationStatus,
} = require('../controllers/cacLlcController');

router.post('/llc/name-reservation',        protect, nameReservation);
router.post('/llc/memorandum/generate',     protect, generateMemoObjects);
router.post('/llc/memorandum/analyse',      protect, analyseMemoObjects);
router.post('/llc/company',                 protect, createCompany);
router.post('/llc/shares',                  protect, registerShares);
router.post('/llc/affiliate',               protect, registerAffiliate);
router.post('/llc/psc',                     protect, registerPsc);
router.post('/llc/submit',                  protect, idempotency(), submitRegistration);
router.get('/llc/registration/:sessionId',        protect, getLlcSession);
router.get('/llc/registration/:sessionId/status', protect, getLlcRegistrationStatus);
router.get('/llc/history',                  protect, getLlcHistory);
router.get('/llc/vas-categories',           protect, getVasCategories);
router.get('/llc/nob/:categoryId',          protect, getVasNatureOfBusiness);

module.exports = router;
