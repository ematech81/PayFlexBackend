'use strict';

/**
 * walletFunding — every money-in and money-back path goes through here.
 *
 *  verifyKoraSignature()   timing-safe webhook signature check
 *  settleTopup()           credit a wallet top-up exactly once, after
 *                          re-verifying the charge with the provider
 *  settleAirtimeToCash()   credit an airtime-to-cash payout exactly once
 *  reversePurchase()       give a failed purchase's money back exactly once
 *
 * Idempotency has three independent layers:
 *   1. an atomic "claim" (findOneAndUpdate on the expected status) so only one
 *      concurrent caller proceeds,
 *   2. the unique (reference, kind) index on the ledger, and
 *   3. the credit + ledger row + Transaction status commit in one Mongo
 *      transaction, so a crash cannot leave a half-applied credit.
 */

const crypto   = require('crypto');
const mongoose = require('mongoose');

const Transaction = require('../models/transaction');
const ledger      = require('./walletLedger');

const CLAIM_STALE_MS = 2 * 60 * 1000; // a 'processing' claim older than this is considered abandoned

// ─── Signature ────────────────────────────────────────────────────────────────

function _safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Kora signs the webhook with HMAC-SHA256 using the secret key. Their docs
 * describe the signed material as the `data` object; some integrations sign the
 * whole body. We accept either form (both require the secret), compare in
 * constant time, and never log the signature or secret.
 */
function verifyKoraSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader) return false;
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');

  const sig = String(signatureHeader).trim().toLowerCase();
  const hmac = (material) => crypto.createHmac('sha256', secret).update(material).digest('hex');

  if (_safeEqualHex(sig, hmac(raw))) return true;

  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed && parsed.data !== undefined) {
      if (_safeEqualHex(sig, hmac(JSON.stringify(parsed.data)))) return true;
    }
  } catch { /* not JSON — fall through */ }

  return false;
}

// ─── Top-up settlement ────────────────────────────────────────────────────────

const toKobo = (n) => Math.round(Number(n) * 100);

async function _claimTopup({ reference, userId }) {
  const now = new Date();
  const base = { reference, type: 'wallet_topup' };
  if (userId) base.userId = userId;

  return Transaction.findOneAndUpdate(
    {
      ...base,
      $or: [
        { status: 'pending' },
        { status: 'processing', 'metadata.claimedAt': { $lt: new Date(now - CLAIM_STALE_MS) } },
      ],
    },
    { $set: { status: 'processing', 'metadata.claimedAt': now } },
    { new: true }
  );
}

/**
 * Credit a pending wallet top-up exactly once.
 *
 * @param {object}   p
 * @param {string}   p.reference   our top-up reference
 * @param {string}  [p.userId]     restrict to this user (API poll); omit for webhook
 * @param {Function} p.fetchCharge async (reference) => provider charge
 *                                 { status, amount, currency }
 * @param {string}  [p.source]     'webhook' | 'poll' (for the ledger only)
 * @returns {Promise<{state: string, transaction?: object, balance?: number, amount?: number}>}
 *   state: 'credited' | 'already_success' | 'pending' | 'failed' |
 *          'amount_mismatch' | 'in_progress' | 'not_found'
 */
async function settleTopup({ reference, userId, fetchCharge, source = 'unknown' }) {
  const claimed = await _claimTopup({ reference, userId });

  if (!claimed) {
    const q = { reference, type: 'wallet_topup' };
    if (userId) q.userId = userId;
    const existing = await Transaction.findOne(q);
    if (!existing) return { state: 'not_found' };
    if (existing.status === 'success') return { state: 'already_success', transaction: existing, amount: existing.amount };
    if (existing.status === 'processing') return { state: 'in_progress', transaction: existing };
    return { state: existing.status === 'failed' ? 'failed' : existing.status, transaction: existing };
  }

  const release = (status, extra = {}) =>
    Transaction.updateOne(
      { _id: claimed._id, status: 'processing' },
      { $set: { status, ...extra } }
    );

  let charge;
  try {
    charge = await fetchCharge(reference);
  } catch (err) {
    await release('pending');
    throw err;
  }

  if (!charge) {
    await release('pending');
    return { state: 'pending', transaction: claimed };
  }

  const providerStatus = String(charge.status || '').toLowerCase();

  if (providerStatus === 'failed' || providerStatus === 'cancelled' || providerStatus === 'expired') {
    await release('failed', { failureReason: `Provider reported ${providerStatus}` });
    return { state: 'failed', transaction: claimed };
  }

  if (providerStatus !== 'success') {
    await release('pending');
    return { state: 'pending', transaction: claimed };
  }

  // The provider says paid — now check it is the payment we expected.
  const currency = String(charge.currency || 'NGN').toUpperCase();
  if (currency !== 'NGN' || toKobo(charge.amount) !== toKobo(claimed.amount)) {
    await release('failed', {
      failureReason: `AMOUNT_MISMATCH expected NGN ${claimed.amount} got ${currency} ${charge.amount}`,
      response: charge,
    });
    console.error(`[walletFunding] AMOUNT_MISMATCH ref ${reference} — needs manual review (no credit given).`);
    return { state: 'amount_mismatch', transaction: claimed };
  }

  // Credit + ledger + status flip, all or nothing.
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const done = await Transaction.findOneAndUpdate(
        { _id: claimed._id, status: 'processing' },
        { $set: { status: 'success', paidAt: new Date(), response: charge } },
        { new: true, session }
      );
      if (!done) { result = { state: 'already_success', transaction: claimed }; return; }

      const { balanceAfter } = await ledger.credit({
        userId: claimed.userId,
        amount: claimed.amount,
        kind: 'topup',
        reference,
        meta: { source },
        session,
      });
      result = { state: 'credited', transaction: done, balance: balanceAfter, amount: claimed.amount };
    });
  } catch (err) {
    if (ledger.isDuplicateKeyError(err)) {
      // The ledger already has this top-up: it was credited by someone else.
      await Transaction.updateOne({ _id: claimed._id }, { $set: { status: 'success' } });
      return { state: 'already_success', transaction: claimed, amount: claimed.amount };
    }
    await release('pending');
    throw err;
  } finally {
    await session.endSession();
  }

  // First qualifying top-up makes the referral count (best effort; never affects the top-up).
  if (result && result.state === 'credited') {
    await require('./referral').qualifyReferral(claimed.userId, claimed.amount);
  }

  return result;
}

// ─── Airtime-to-cash settlement ───────────────────────────────────────────────

/**
 * Credit an airtime-to-cash payout exactly once. The amount credited is the one
 * we computed when the request was created (`transaction.amount`) — never a
 * number supplied by a webhook body.
 */
async function settleAirtimeToCash({ reference }) {
  const claimed = await Transaction.findOneAndUpdate(
    { reference, type: 'airtime_conversion', status: 'pending' },
    { $set: { status: 'processing', 'metadata.claimedAt': new Date() } },
    { new: true }
  );
  if (!claimed) {
    const existing = await Transaction.findOne({ reference, type: 'airtime_conversion' });
    return { state: existing ? (existing.status === 'success' ? 'already_success' : existing.status) : 'not_found' };
  }

  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const done = await Transaction.findOneAndUpdate(
        { _id: claimed._id, status: 'processing' },
        { $set: { status: 'success', paidAt: new Date() } },
        { new: true, session }
      );
      if (!done) { result = { state: 'already_success' }; return; }
      const { balanceAfter } = await ledger.credit({
        userId: claimed.userId, amount: claimed.amount, kind: 'a2c_credit', reference, session,
      });
      result = { state: 'credited', balance: balanceAfter, amount: claimed.amount };
    });
  } catch (err) {
    await Transaction.updateOne({ _id: claimed._id, status: 'processing' }, { $set: { status: 'pending' } });
    if (ledger.isDuplicateKeyError(err)) return { state: 'already_success' };
    throw err;
  } finally {
    await session.endSession();
  }
  return result;
}

// ─── Purchase reversal ────────────────────────────────────────────────────────

/**
 * Give a failed purchase's money back exactly once.
 *
 * @param {object} p
 * @param {object} p.tx            the Transaction (must have _id, userId, reference, amount)
 * @param {string} p.reason        why (stored on the transaction, shown to support)
 * @param {object} [p.response]    provider response to keep for support
 * @param {string} [p.finalStatus] 'failed' (vendor declined) or 'refunded' (resolved later)
 * @param {string[]} [p.allowedFrom] statuses the transaction may be in; default pending/processing
 * @returns {Promise<{reversed: boolean, balance?: number}>}
 */
async function reversePurchase({ tx, reason, response, finalStatus = 'failed', allowedFrom = ['pending', 'processing'] }) {
  const session = await mongoose.startSession();
  let result = { reversed: false };
  try {
    await session.withTransaction(async () => {
      const moved = await Transaction.findOneAndUpdate(
        { _id: tx._id, status: { $in: allowedFrom } },
        { $set: { status: finalStatus, failureReason: reason, refundedAt: new Date(), ...(response ? { response } : {}) } },
        { new: true, session }
      );
      if (!moved) { result = { reversed: false }; return; } // already resolved by someone else

      const { balanceAfter } = await ledger.credit({
        userId: tx.userId,
        amount: tx.amount,
        kind: 'reversal',
        reference: tx.reference,
        session,
      });
      result = { reversed: true, balance: balanceAfter };
    });
  } catch (err) {
    if (ledger.isDuplicateKeyError(err)) return { reversed: false, duplicate: true };
    throw err;
  } finally {
    await session.endSession();
  }
  return result;
}

module.exports = {
  verifyKoraSignature,
  settleTopup,
  settleAirtimeToCash,
  reversePurchase,
};
