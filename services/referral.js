'use strict';

/**
 * Referral qualification.
 *
 * A referral COUNTS (totalReferrals + 1 for the referrer) only when the referred user's first
 * wallet funding of at least REFERRAL_QUALIFY_MIN_FUNDING (default ₦1,000) is credited — i.e. real
 * money has entered PayFlex. Test money, referral rewards and reversed purchases never qualify.
 * It can happen at most once per referred user (atomic, inside one DB transaction).
 */

const mongoose = require('mongoose');
const User = require('../models/user');
const audit = require('./audit');

const minFunding = (env = process.env) => {
  const n = Number(env.REFERRAL_QUALIFY_MIN_FUNDING);
  return Number.isFinite(n) && n > 0 ? n : 1000;
};

const normaliseCode = (code) => String(code || '').trim().toUpperCase();

/** Look up an active referrer by code. Returns the user's _id or null. */
async function findReferrerId(code) {
  const c = normaliseCode(code);
  if (!c || c.length > 40) return null;
  const referrer = await User.findOne({ referralCode: c, isActive: { $ne: false } }).select('_id').lean();
  return referrer ? referrer._id : null;
}

/**
 * Called after a verified wallet funding is credited. Never throws: a referral problem must
 * never turn a successful top-up into an error.
 * @returns {Promise<{qualified:boolean, reason?:string}>}
 */
async function qualifyReferral(userId, fundedAmount, { env = process.env, log = console } = {}) {
  try {
    if (!(Number(fundedAmount) >= minFunding(env))) return { qualified: false, reason: 'below_minimum' };

    const session = await mongoose.startSession();
    let result = { qualified: false, reason: 'not_referred_or_already_counted' };
    try {
      await session.withTransaction(async () => {
        // withTransaction may RETRY this callback after a write conflict: start from a clean slate,
        // otherwise a result left over from an aborted attempt would be reported as success.
        result = { qualified: false, reason: 'not_referred_or_already_counted' };
        // Exactly one caller can flip referralQualifiedAt from empty to a date.
        const referred = await User.findOneAndUpdate(
          { _id: userId, referredBy: { $exists: true, $ne: null }, referralQualifiedAt: null },
          { $set: { referralQualifiedAt: new Date() } },
          { new: true, session }
        ).select('referredBy');
        if (!referred) return;

        const bumped = await User.updateOne({ _id: referred.referredBy }, { $inc: { totalReferrals: 1 } }, { session });
        if (!bumped.matchedCount) {
          // Referrer no longer exists: undo the flag so nothing is half-done.
          await User.updateOne({ _id: userId }, { $unset: { referralQualifiedAt: '' } }, { session });
          return;
        }
        result = { qualified: true, referrerId: referred.referredBy };
      });
    } finally {
      await session.endSession();
    }

    if (result.qualified) {
      audit.record({ event: 'referral_qualified', userId: result.referrerId, meta: { referredUserId: String(userId) } });
    }
    return { qualified: result.qualified, reason: result.reason };
  } catch (err) {
    log.error('[referral] qualification failed (top-up unaffected):', err.message);
    return { qualified: false, reason: 'error' };
  }
}

module.exports = { qualifyReferral, findReferrerId, normaliseCode, minFunding };
