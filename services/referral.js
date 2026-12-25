'use strict';

/**
 * Referral rules — one place for everything that decides whether a referral is real and payable.
 *
 * A referred user COUNTS (referrer's totalReferrals + 1, once) when BOTH are true:
 *   1. a wallet top-up of at least REFERRAL_QUALIFY_MIN_FUNDING (default ₦1,000) was credited, AND
 *   2. they completed at least one successful purchase (airtime, data, electricity, TV, betting,
 *      exam pin, education).
 * Test money, referral rewards and reversed/failed purchases never satisfy either condition.
 *
 * A counted referral only unlocks milestone rewards after a HOLD of REFERRAL_HOLD_DAYS (default 14)
 * and only while the referred account is still active and its qualifying purchase still stands.
 *
 * Payouts are limited by REFERRAL_MONTHLY_CAP (₦, per UTC month) and can be switched off at any
 * time with REFERRAL_REWARDS_PAUSED=true (see budget helpers below).
 */

const mongoose = require('mongoose');
const User = require('../models/user');
const Transaction = require('../models/transaction');
const ReferralBudget = require('../models/referralBudget');
const audit = require('./audit');

const DAY_MS = 86400000;
const PURCHASE_TYPES = ['airtime', 'data', 'electricity', 'tv', 'betting', 'exam_pin', 'education'];
const SUCCESS_STATUSES = ['success', 'completed'];

// ── configuration (read at call time so a Railway variable change needs only a restart) ──
const posNum = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const minFunding = (env = process.env) => posNum(env.REFERRAL_QUALIFY_MIN_FUNDING, 1000);
const holdDays = (env = process.env) => posNum(env.REFERRAL_HOLD_DAYS, 14);
const monthlyCap = (env = process.env) => posNum(env.REFERRAL_MONTHLY_CAP, 250000);
const rewardsPaused = (env = process.env) => env.REFERRAL_REWARDS_PAUSED === 'true';

const normaliseCode = (code) => String(code || '').trim().toUpperCase();
const monthKey = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);

// ── sign-up helper ───────────────────────────────────────────────────────────
/** Look up an active referrer by code. Returns the user's _id or null. */
async function findReferrerId(code) {
  const c = normaliseCode(code);
  if (!c || c.length > 40) return null;
  const referrer = await User.findOne({ referralCode: c, isActive: { $ne: false } }).select('_id').lean();
  return referrer ? referrer._id : null;
}

// ── conditions ───────────────────────────────────────────────────────────────
/** Of the given user ids, which have credited a top-up ≥ the minimum? */
async function fundedUsers(ids, env = process.env) {
  if (!ids.length) return new Set();
  const found = await Transaction.distinct('userId', {
    userId: { $in: ids }, type: 'wallet_topup', status: 'success', amount: { $gte: minFunding(env) },
  });
  return new Set(found.map(String));
}

/** Of the given user ids, which have at least one successful purchase? */
async function purchasingUsers(ids) {
  if (!ids.length) return new Set();
  const found = await Transaction.distinct('userId', {
    userId: { $in: ids }, type: { $in: PURCHASE_TYPES }, status: { $in: SUCCESS_STATUSES },
  });
  return new Set(found.map(String));
}

/** Ids (as strings) that satisfy BOTH qualifying conditions. */
async function usersMeetingConditions(ids, env = process.env) {
  const funded = await fundedUsers(ids, env);
  const fundedIds = ids.filter((id) => funded.has(String(id)));
  const purchased = await purchasingUsers(fundedIds);
  return new Set(fundedIds.map(String).filter((id) => purchased.has(id)));
}

// ── qualification ────────────────────────────────────────────────────────────
/**
 * Count the referral for ONE referred user if both conditions are met. Idempotent and race-safe:
 * only one caller can flip referralQualifiedAt, and the referrer's counter moves in the same
 * DB transaction. Never throws (a referral problem must never break a top-up or a sweep).
 */
async function qualifyReferral(userId, { env = process.env, log = console } = {}) {
  try {
    const candidate = await User.findOne({
      _id: userId, referredBy: { $exists: true, $ne: null }, referralQualifiedAt: null, isActive: { $ne: false },
    }).select('_id').lean();
    if (!candidate) return { qualified: false, reason: 'not_referred_or_already_counted' };

    const ok = await usersMeetingConditions([candidate._id], env);
    if (!ok.has(String(candidate._id))) return { qualified: false, reason: 'conditions_not_met' };

    const session = await mongoose.startSession();
    let result = { qualified: false, reason: 'not_referred_or_already_counted' };
    try {
      await session.withTransaction(async () => {
        // withTransaction may RETRY this callback after a write conflict: start from a clean slate,
        // otherwise a result left over from an aborted attempt would be reported as success.
        result = { qualified: false, reason: 'not_referred_or_already_counted' };
        const referred = await User.findOneAndUpdate(
          { _id: userId, referredBy: { $exists: true, $ne: null }, referralQualifiedAt: null },
          { $set: { referralQualifiedAt: new Date() } },
          { new: true, session }
        ).select('referredBy');
        if (!referred) return;

        const bumped = await User.updateOne({ _id: referred.referredBy }, { $inc: { totalReferrals: 1 } }, { session });
        if (!bumped.matchedCount) {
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
    log.error('[referral] qualification failed:', err.message);
    return { qualified: false, reason: 'error' };
  }
}

/**
 * Find referred users who have not been counted yet and count those who now meet both conditions.
 * Safe to run on several instances at once (the flip in qualifyReferral is atomic).
 */
async function sweepPendingReferrals({ batch = 500, env = process.env, log = console } = {}) {
  const summary = { checked: 0, qualified: 0 };
  try {
    let lastId = null;
    for (;;) {
      const q = { referredBy: { $exists: true, $ne: null }, referralQualifiedAt: null, isActive: { $ne: false } };
      if (lastId) q._id = { $gt: lastId };
      const page = await User.find(q).select('_id').sort({ _id: 1 }).limit(batch).lean();
      if (!page.length) break;
      lastId = page[page.length - 1]._id;
      const ids = page.map((u) => u._id);
      summary.checked += ids.length;
      const ready = await usersMeetingConditions(ids, env);
      for (const id of ids.filter((x) => ready.has(String(x)))) {
        const r = await qualifyReferral(id, { env, log });
        if (r.qualified) summary.qualified += 1;
      }
      if (page.length < batch) break;
    }
  } catch (err) {
    log.error('[referral] sweep failed:', err.message);
  }
  return summary;
}

function startReferralSweep({ log = console } = {}) {
  if (process.env.NODE_ENV === 'test' || process.env.REFERRAL_SWEEP === 'false') return null;
  const run = () => sweepPendingReferrals({ log }).then((s) => { if (s.qualified) log.log(`[referral] sweep counted ${s.qualified} referral(s)`); });
  setTimeout(run, 45 * 1000);
  return setInterval(run, 10 * 60 * 1000);
}

// ── the hold: which counted referrals are payable now? ───────────────────────
/**
 * Number of the referrer's referrals that are past the hold AND still valid:
 * counted ≥ holdDays ago, referred account still active, and a successful purchase still stands
 * (a purchase that was refunded/reversed no longer counts).
 */
async function matureReferralCount(referrerId, { now = Date.now(), env = process.env } = {}) {
  const cutoff = new Date(now - holdDays(env) * DAY_MS);
  const counted = await User.find({
    referredBy: referrerId, referralQualifiedAt: { $ne: null, $lte: cutoff }, isActive: { $ne: false },
  }).select('_id').lean();
  if (!counted.length) return 0;
  const stillPurchasing = await purchasingUsers(counted.map((u) => u._id));
  return counted.filter((u) => stillPurchasing.has(String(u._id))).length;
}

/** Status of a referred user for display: pending | holding | counted (+ release date while holding). */
function referralStatus(referred, { now = Date.now(), env = process.env } = {}) {
  if (!referred.referralQualifiedAt) return { status: 'pending' };
  const releasesAt = new Date(new Date(referred.referralQualifiedAt).getTime() + holdDays(env) * DAY_MS);
  return releasesAt.getTime() > now ? { status: 'holding', releasesAt } : { status: 'counted' };
}

// ── monthly budget ───────────────────────────────────────────────────────────
/**
 * Reserve `amount` from this month's budget. Atomic: concurrent callers can never exceed the cap.
 * @returns {Promise<boolean>} false when the month's budget cannot cover it.
 */
async function reserveBudget(amount, { now = Date.now(), env = process.env } = {}) {
  const cap = monthlyCap(env);
  if (!(amount > 0) || amount > cap) return false;
  const month = monthKey(now);
  const filter = { month, paid: { $lte: cap - amount } };
  const inc = { $inc: { paid: amount } };
  try {
    return Boolean(await ReferralBudget.findOneAndUpdate(filter, inc, { new: true, upsert: true, setDefaultsOnInsert: true }));
  } catch (err) {
    if (!(err && err.code === 11000)) throw err;
    // The month's document already exists (it was created by someone else between our check and our
    // insert, or it is too full). Retry as a plain conditional update: it matches only if there is room.
    return Boolean(await ReferralBudget.findOneAndUpdate(filter, inc, { new: true }));
  }
}

/** Give back a reservation (the payout did not happen). */
async function releaseBudget(amount, { now = Date.now() } = {}) {
  await ReferralBudget.updateOne({ month: monthKey(now) }, { $inc: { paid: -amount } });
}

module.exports = {
  PURCHASE_TYPES, SUCCESS_STATUSES,
  minFunding, holdDays, monthlyCap, rewardsPaused, normaliseCode, monthKey,
  findReferrerId, usersMeetingConditions, qualifyReferral, sweepPendingReferrals, startReferralSweep,
  matureReferralCount, referralStatus, reserveBudget, releaseBudget,
};
