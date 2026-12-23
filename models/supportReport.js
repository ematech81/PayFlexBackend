'use strict';

/**
 * SupportReport — an in-app "Report a problem" ticket, optionally tied to a
 * transaction reference. Stored server-side so support can see it even if the
 * user's mail app never sends the email.
 */
const mongoose = require('mongoose');

const supportReportSchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  ticketId:    { type: String, required: true, unique: true },
  reference:   { type: String, index: true },          // transaction reference (verified to belong to the user)
  transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
  issueType:   { type: String, required: true, enum: ['not_delivered', 'wrong_amount', 'double_charge', 'no_refund', 'wrong_recipient', 'other'] },
  description: { type: String, maxlength: 1000, default: '' },
  status:      { type: String, enum: ['open', 'in_review', 'resolved'], default: 'open', index: true },
  createdAt:   { type: Date, default: Date.now },
});

module.exports = mongoose.models.SupportReport || mongoose.model('SupportReport', supportReportSchema);
