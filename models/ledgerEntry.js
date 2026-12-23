'use strict';

/**
 * LedgerEntry — append-only record of every balance-changing event.
 *
 * One row per credit/debit, written in the SAME Mongo session as the balance
 * change, so the ledger can never disagree with the wallet.
 *
 * The unique index on (reference, kind) is a second, database-level guard
 * against double-processing: crediting the same top-up reference twice, or
 * reversing the same purchase twice, fails with a duplicate-key error and the
 * surrounding transaction rolls back.
 *
 * Never store tokens, OTPs, PINs, card data or personal details in `meta`.
 */

const mongoose = require('mongoose');

const ledgerEntrySchema = new mongoose.Schema({
  userId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  direction:     { type: String, enum: ['credit', 'debit'], required: true },
  amount:        { type: Number, required: true, min: 0 },
  balanceBefore: { type: Number, required: true },
  balanceAfter:  { type: Number, required: true },
  reference:     { type: String },
  kind: {
    type: String,
    required: true,
    // topup | purchase | reversal | a2c_credit | referral_bonus | admin_adjustment | test_funds
  },
  meta:          { type: mongoose.Schema.Types.Mixed },
  createdAt:     { type: Date, default: Date.now, index: true },
});

ledgerEntrySchema.index(
  { reference: 1, kind: 1 },
  { unique: true, partialFilterExpression: { reference: { $type: 'string' } } }
);

// Append-only: ledger rows can be created, never changed or removed through Mongoose.
const _blocked = () => { throw new Error('LedgerEntry is append-only.'); };
['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne',
 'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndRemove'].forEach((op) =>
  ledgerEntrySchema.pre(op, _blocked));
ledgerEntrySchema.pre('save', function () { if (!this.isNew) _blocked(); });

module.exports =
  mongoose.models.LedgerEntry || mongoose.model('LedgerEntry', ledgerEntrySchema);
