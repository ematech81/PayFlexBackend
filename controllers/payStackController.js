'use strict';

/**
 * Kora Pay wallet top-up controller
 * Routes (unchanged): /api/payment/*
 *
 * Flow:
 *   1. POST /initialize  → create pending Transaction, get checkout_url from Kora
 *   2. User pays on Kora checkout page
 *   3. Kora fires webhook → POST /webhook  → credit wallet atomically
 *   4. Frontend polls  GET /verify/:ref    → confirm status + get new balance
 */

const axios    = require('axios');
const crypto   = require('crypto');
const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const User        = require('../models/user');
const limits = require('../services/limits');
const { verifyKoraSignature, settleTopup } = require('../services/walletFunding');

const KORA_BASE = 'https://api.korapay.com/merchant/api/v1';

const koraApi = axios.create({
  baseURL: KORA_BASE,
  headers: { 'Content-Type': 'application/json' },
});

const _authHeader = () => ({
  Authorization: `Bearer ${process.env.KORA_SECRET_KEY}`,
});

// ─── Initialize ───────────────────────────────────────────────────────────────
exports.initializePayment = async (req, res) => {
  try {
    const { amount } = req.body;
    const userId = req.user._id || req.user.id;

    if (!amount || Number(amount) < 100) {
      return res.status(400).json({ success: false, message: 'Minimum top-up amount is ₦100.' });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    if (!user.email) {
      return res.status(400).json({ success: false, message: 'An email address is required to process card payments. Please add one to your profile.' });
    }

    try {
      limits.assertFundingAllowed({ amount: Number(amount), currentBalance: user.walletBalance || 0 });
    } catch (limitErr) {
      if (limitErr.code === 'LIMIT_EXCEEDED') {
        require('../services/audit').record({ event: 'limit_rejected', userId, amount: Number(amount), meta: { limit: limitErr.limit } });
        return res.status(limitErr.httpStatus || 400).json({ success: false, message: limitErr.message });
      }
      throw limitErr;
    }

    const reference = `PF_TOPUP_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const amountNaira = Number(amount);

    // Create pending transaction BEFORE calling Kora — so we never lose a payment
    await Transaction.create({
      userId: user._id,
      type: 'wallet_topup',
      amount: amountNaira,
      reference,
      status: 'pending',
      paymentMethod: 'card',
      metadata: { koraRef: reference },
    });

    const koraRes = await koraApi.post('/charges/initialize', {
      amount: amountNaira,
      currency: 'NGN',
      reference,
      notification_url: `${process.env.BASE_URL}/api/payment/webhook`,
      redirect_url:     process.env.KORA_REDIRECT_URL || `${process.env.BASE_URL}/payment/complete`,
      customer: {
        name:  `${user.firstName} ${user.lastName}`.trim(),
        email: user.email,
      },
    }, { headers: _authHeader() });

    if (!koraRes.data?.status) {
      return res.status(502).json({ success: false, message: koraRes.data?.message || 'Failed to initialize payment with Kora.' });
    }

    return res.json({
      success: true,
      data: {
        reference,
        checkout_url: koraRes.data.data.checkout_url,
      },
    });
  } catch (err) {
    console.error('[koraPayController] initializePayment error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to initialize payment.' });
  }
};

// ─── Provider re-query (authoritative status) ─────────────────────────────────
const _defaultFetchCharge = async (reference) => {
  const koraRes = await koraApi.get(`/charges/${encodeURIComponent(reference)}`, { headers: _authHeader() });
  return koraRes.data?.data || null;
};
let _fetchCharge = _defaultFetchCharge;
// Test hook only — lets tests stub the provider without touching the network.
exports.__setFetchChargeForTests = (fn) => { _fetchCharge = fn || _defaultFetchCharge; };

// ─── Verify (frontend polls this after the user pays) ─────────────────────────
// Scoped to the calling user. The wallet is credited only after the provider
// confirms status, currency and amount (see services/walletFunding.settleTopup).
exports.verifyPayment = async (req, res) => {
  try {
    const { reference } = req.params;
    const userId = req.user._id || req.user.id;

    const outcome = await settleTopup({
      reference,
      userId,
      fetchCharge: _fetchCharge,
      source: 'poll',
    });

    switch (outcome.state) {
      case 'not_found':
        return res.status(404).json({ success: false, message: 'Transaction not found.' });

      case 'credited':
        return res.json({
          success: true,
          status: 'success',
          message: `₦${Number(outcome.amount).toLocaleString()} added to your wallet.`,
          data: { amount: outcome.amount, newBalance: outcome.balance, reference },
        });

      case 'already_success': {
        const user = await User.findById(userId);
        return res.json({
          success: true,
          status: 'success',
          message: 'Payment already processed.',
          data: { amount: outcome.amount, newBalance: user?.walletBalance ?? 0 },
        });
      }

      case 'failed':
        return res.json({ success: true, status: 'failed', message: 'Payment was not completed.' });

      case 'amount_mismatch':
        return res.json({
          success: true,
          status: 'failed',
          message: 'We could not confirm this payment amount. Please contact support with your reference.',
        });

      default: // pending | in_progress
        return res.json({ success: true, status: 'pending', message: 'Payment not yet completed.' });
    }
  } catch (err) {
    console.error('[koraPayController] verifyPayment error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to verify payment.' });
  }
};

// ─── Webhook (Kora fires this when payment completes) ─────────────────────────
// Signature is checked first. The wallet is credited only after we re-query Kora
// ourselves, so the webhook body is a hint, never the source of truth.
// Processing errors return 500 so Kora retries; retries are safe (idempotent).
exports.handleWebhook = async (req, res) => {
  try {
    // req.body is a raw Buffer (express.raw applied in server.js)
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));

    if (!verifyKoraSignature(rawBody, req.headers['x-korapay-signature'], process.env.KORA_SECRET_KEY)) {
      console.warn('[koraPayWebhook] Invalid signature — rejected.');
      return res.status(401).json({ received: false });
    }

    let payload;
    try { payload = JSON.parse(rawBody.toString('utf8')); } catch {
      console.warn('[koraPayWebhook] Could not parse body.');
      return res.status(400).json({ received: false });
    }

    const { reference, status } = payload.data || {};
    if (!reference) return res.status(200).json({ received: true });

    // ── charge.success — wallet top-up ───────────────────────────────────────
    if (payload.event === 'charge.success' && status === 'success') {
      const outcome = await settleTopup({
        reference,
        fetchCharge: _fetchCharge,
        source: 'webhook',
      });
      console.log(`[koraPayWebhook] ref ${reference} → ${outcome.state}`);
      return res.status(200).json({ received: true });
    }

    // Everything else (transfer.* etc.) keeps its existing handling below.
    res.status(200).json({ received: true });
    await _handleOtherEvents(payload, reference);
  } catch (err) {
    console.error('[koraPayWebhook] Unhandled error:', err.message);
    if (!res.headersSent) return res.status(500).json({ received: false });
  }
};

async function _handleOtherEvents(payload, reference) {
  try {
    // ── transfer.success ─────────────────────────────────────────────────────
    if (payload.event === 'transfer.success') {
      const tx = await Transaction.findOne({ reference, type: 'bank_transfer' });
      if (!tx || tx.status !== 'pending') return;
      await Transaction.findByIdAndUpdate(tx._id, { status: 'success', response: payload.data });
      console.log(`[koraPayWebhook] Transfer success ref ${reference}`);
      return;
    }

    // ── transfer.failed ──────────────────────────────────────────────────────
    if (payload.event === 'transfer.failed') {
      const tx = await Transaction.findOne({ reference, type: 'bank_transfer' });
      if (!tx || tx.status !== 'pending') return;
      // Refund wallet
      const user = await User.findById(tx.userId).select('+walletBalance');
      if (user) {
        user.walletBalance = (user.walletBalance || 0) + tx.amount;
        await user.save();
        console.log(`[koraPayWebhook] Transfer failed — refunded ₦${tx.amount} to user ${user._id} ref ${reference}`);
      }
      await Transaction.findByIdAndUpdate(tx._id, { status: 'failed', response: payload.data });
      return;
    }
  } catch (err) {
    console.error('[koraPayWebhook] Unhandled error:', err.message);
  }
}

// ─── Payment history ──────────────────────────────────────────────────────────
exports.getPaymentHistory = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const { page = 1, limit = 20 } = req.query;

    const [transactions, total] = await Promise.all([
      Transaction.find({ userId, type: 'wallet_topup' })
        .sort({ createdAt: -1 })
        .limit(parseInt(limit))
        .skip((parseInt(page) - 1) * parseInt(limit))
        .select('-response')
        .lean(),
      Transaction.countDocuments({ userId, type: 'wallet_topup' }),
    ]);

    return res.json({ success: true, data: { transactions, total, page: parseInt(page) } });
  } catch (err) {
    console.error('[koraPayController] getPaymentHistory error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch payment history.' });
  }
};
