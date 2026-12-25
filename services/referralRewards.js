'use strict';

/**
 * Referral milestone rewards — the single source of truth.
 * Each milestone is claimed ONCE per user and is paid in addition to earlier milestones
 * (reaching 250 referrals means all four have been claimed: ₦52,000 in total).
 *
 *   20 referrals  → ₦2,000
 *   80 referrals  → ₦5,000
 *   150 referrals → ₦15,000
 *   250 referrals → ₦30,000
 */
const MILESTONES = Object.freeze([
  Object.freeze({ count: 20,  reward: 2000 }),
  Object.freeze({ count: 80,  reward: 5000 }),
  Object.freeze({ count: 150, reward: 15000 }),
  Object.freeze({ count: 250, reward: 30000 }),
]);

function milestoneReward(milestone) {
  const n = Number(milestone);
  if (!Number.isInteger(n)) return null;
  const m = MILESTONES.find((x) => x.count === n);
  return m ? m.reward : null;
}

const TOTAL_MILESTONE_REWARDS = MILESTONES.reduce((sum, m) => sum + m.reward, 0);

module.exports = { MILESTONES, milestoneReward, TOTAL_MILESTONE_REWARDS };
