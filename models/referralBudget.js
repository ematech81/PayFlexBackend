'use strict';

const mongoose = require('mongoose');

/**
 * Monthly spending counter for referral milestone rewards (one document per UTC month, "YYYY-MM").
 * `paid` is only ever changed by atomic conditional updates in services/referral.js, so concurrent
 * claims can never push the month past REFERRAL_MONTHLY_CAP.
 */
const referralBudgetSchema = new mongoose.Schema(
  {
    month: { type: String, required: true, unique: true },
    paid:  { type: Number, required: true, default: 0, min: 0 },
  },
  { timestamps: true }
);

module.exports = mongoose.models.ReferralBudget || mongoose.model('ReferralBudget', referralBudgetSchema);
