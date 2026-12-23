'use strict';

/**
 * AuditLog — append-only trail of security- and money-relevant EVENTS
 * (who, what, when, from where). Balance movements themselves live in
 * LedgerEntry; this records the actions around them (logins, lockouts, PIN
 * changes, deletions, refunds, limit rejections).
 *
 * Never store PINs, OTPs, tokens, passwords, card or ID numbers here —
 * services/audit.js scrubs `meta` before writing.
 */
const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema({
  event:     { type: String, required: true, index: true },
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
  ip:        { type: String },
  reference: { type: String },
  amount:    { type: Number },
  meta:      { type: mongoose.Schema.Types.Mixed },
  createdAt: { type: Date, default: Date.now, index: true },
});

const _blocked = () => { throw new Error('AuditLog is append-only.'); };
['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne',
 'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndRemove'].forEach((op) =>
  auditLogSchema.pre(op, _blocked));
auditLogSchema.pre('save', function () { if (!this.isNew) _blocked(); });

module.exports = mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);
