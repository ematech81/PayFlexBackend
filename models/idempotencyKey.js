'use strict';

/**
 * IdempotencyKey — remembers the outcome of a purchase request so that a retry
 * (double-tap, flaky network, app resend) with the same Idempotency-Key header
 * returns the stored result instead of charging again.
 *
 * Rows expire automatically after 24 h (TTL index).
 */

const mongoose = require('mongoose');

const idempotencyKeySchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  key:         { type: String, required: true },
  fingerprint: { type: String, required: true },   // hash of route + body (never stores the PIN)
  state:       { type: String, enum: ['in_progress', 'done'], default: 'in_progress' },
  status:      { type: Number },                   // stored HTTP status
  body:        { type: mongoose.Schema.Types.Mixed },
  createdAt:   { type: Date, default: Date.now },
  expiresAt:   { type: Date, required: true },
});

idempotencyKeySchema.index({ userId: 1, key: 1 }, { unique: true });
idempotencyKeySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports =
  mongoose.models.IdempotencyKey || mongoose.model('IdempotencyKey', idempotencyKeySchema);
