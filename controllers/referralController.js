// controllers/referralController.js
const User = require('../models/user');
const Transaction = require('../models/transaction');
const crypto = require('crypto');
const walletLedger = require('../services/walletLedger');
const { MILESTONES, milestoneReward } = require('../services/referralRewards');
const referralService = require('../services/referral');

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Generate unique referral code
 */
const generateReferralCode = (firstName, lastName) => {
  // Create code from firstName + random string
  const namePrefix = firstName.substring(0, 4).toUpperCase();
  const randomSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${namePrefix}${randomSuffix}`;
};

// ============================================
// GET USER REFERRAL INFO
// ============================================

exports.getReferralInfo = async (req, res) => {
  try {
    const userId = req.user._id;

    console.log('📊 Getting referral info for user:', userId);

    const user = await User.findById(userId).select(
      'referralCode referralLink totalReferrals referralEarnings referredBy claimedMilestones'
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    // Generate referral code if not exists
    if (!user.referralCode) {
      user.referralCode = generateReferralCode(req.user.firstName, req.user.lastName);
      user.referralLink = `https://payflex.app/ref/${user.referralCode}`;
      await user.save();
    }

    // Get list of referred users
    const referredUsersRaw = await User.find({ referredBy: userId })
      .select('firstName lastName email createdAt referralQualifiedAt isActive')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const maskEmail = (e) => (e ? `${String(e).slice(0, 3)}***` : '');
    const referredUsers = referredUsersRaw.map((u) => ({
      _id: u._id, firstName: u.firstName, lastName: u.lastName, email: maskEmail(u.email), createdAt: u.createdAt,
      ...referralService.referralStatus(u),
      qualified: Boolean(u.referralQualifiedAt),
    }));
    const pendingReferrals = await User.countDocuments({ referredBy: userId, referralQualifiedAt: null, isActive: { $ne: false } });
    const total = user.totalReferrals || 0;
    // Referrals past the hold and still valid: this, not the raw total, is what unlocks rewards.
    const matureReferrals = await referralService.matureReferralCount(userId);
    const next = MILESTONES.find((m) => !(user.claimedMilestones || []).includes(m.count));

    // Get referral transactions
    const referralTransactions = await Transaction.find({
      userId: userId,
      type: 'referral_bonus',
    })
      .select('amount createdAt description')
      .sort({ createdAt: -1 })
      .limit(20);

    res.json({
      success: true,
      data: {
        referralCode: user.referralCode,
        referralLink: user.referralLink,
        totalReferrals: user.totalReferrals || 0,
        totalEarnings: user.referralEarnings || 0,
        referredUsers,
        milestones: MILESTONES,
        claimedMilestones: user.claimedMilestones || [],
        recentTransactions: referralTransactions,
        pendingReferrals,
        matureReferrals,
        holdDays: referralService.holdDays(),
        qualifyMinFunding: referralService.minFunding(),
        rewardsPaused: referralService.rewardsPaused(),
        nextMilestone: next ? { count: next.count, reward: next.reward, remaining: Math.max(next.count - matureReferrals, 0) } : null,
      },
    });
  } catch (error) {
    console.error('❌ Get Referral Info Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to get referral information',
    });
  }
};

// ============================================
// VALIDATE REFERRAL CODE
// ============================================

exports.validateReferralCode = async (req, res) => {
  try {
    const { referralCode } = req.body;

    if (!referralCode) {
      return res.status(400).json({
        success: false,
        message: 'Referral code is required',
      });
    }

    const referrer = await User.findOne({ referralCode: referralService.normaliseCode(referralCode) }).select('firstName lastName');

    if (!referrer) {
      return res.status(404).json({
        success: false,
        message: 'Invalid referral code',
      });
    }

    // Cannot refer yourself
    if (referrer._id.toString() === req.user._id.toString()) {
      return res.status(400).json({
        success: false,
        message: 'You cannot use your own referral code',
      });
    }

    res.json({
      success: true,
      message: 'Valid referral code',
      data: {
        referrerName: `${referrer.firstName} ${referrer.lastName}`,
      },
    });
  } catch (error) {
    console.error('❌ Validate Referral Code Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to validate referral code',
    });
  }
};

// ============================================
// APPLY REFERRAL CODE (During signup)
// ============================================

exports.applyReferralCode = async (req, res) => {
  try {
    const { referralCode } = req.body;
    const newUserId = req.user._id;

    // Late entry of a code (people forget at sign-up). No money moves here: the referral only
    // COUNTS after this user's first qualifying wallet funding (services/referral.js).
    const newUser = await User.findById(newUserId).select('referredBy referralQualifiedAt createdAt');
    if (!newUser) return res.status(404).json({ success: false, message: 'User not found' });

    if (newUser.referredBy) {
      return res.status(400).json({ success: false, message: 'You have already used a referral code' });
    }
    const windowDays = Number(process.env.REFERRAL_LATE_APPLY_DAYS) > 0 ? Number(process.env.REFERRAL_LATE_APPLY_DAYS) : 7;
    if (Date.now() - new Date(newUser.createdAt).getTime() > windowDays * 86400000) {
      return res.status(400).json({ success: false, message: `A referral code can only be added within ${windowDays} days of creating your account` });
    }

    const referrerId = await referralService.findReferrerId(referralCode);
    if (!referrerId) {
      return res.status(404).json({ success: false, message: 'Invalid referral code' });
    }
    if (String(referrerId) === String(newUserId)) {
      return res.status(400).json({ success: false, message: 'You cannot use your own referral code' });
    }

    // Only set it if nobody did in the meantime.
    const linked = await User.findOneAndUpdate(
      { _id: newUserId, referredBy: { $exists: false } },
      { $set: { referredBy: referrerId } },
      { new: true }
    );
    if (!linked) return res.status(400).json({ success: false, message: 'You have already used a referral code' });

    const referrer = await User.findById(referrerId).select('firstName lastName');
    const min = referralService.minFunding();

    res.json({
      success: true,
      message: `Referral code applied. It counts once you fund your wallet with ₦${min.toLocaleString()} or more.`,
      data: {
        referrerName: `${referrer.firstName} ${referrer.lastName}`,
        qualifyMinFunding: min,
      },
    });
  } catch (error) {
    console.error('❌ Apply Referral Code Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to apply referral code',
    });
  }
};

// ============================================
// GET REFERRAL LEADERBOARD
// ============================================

exports.getLeaderboard = async (req, res) => {
  try {
    const { limit = 50 } = req.query;

    console.log('🏆 Getting referral leaderboard');

    const topReferrers = await User.find({ totalReferrals: { $gt: 0 } })
      .select('firstName lastName email totalReferrals referralEarnings')
      .sort({ totalReferrals: -1 })
      .limit(parseInt(limit));

    // Find current user's rank
    const currentUserReferrals = req.user.totalReferrals || 0;
    const usersAbove = await User.countDocuments({
      totalReferrals: { $gt: currentUserReferrals },
    });
    const currentUserRank = usersAbove + 1;

    res.json({
      success: true,
      data: {
        leaderboard: topReferrers.map((user, index) => ({
          rank: index + 1,
          name: `${user.firstName} ${user.lastName}`,
          email: user.email.substring(0, 3) + '***', // Privacy
          totalReferrals: user.totalReferrals,
          totalEarnings: user.referralEarnings,
        })),
        currentUserRank,
        currentUserReferrals,
      },
    });
  } catch (error) {
    console.error('❌ Get Leaderboard Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to get leaderboard',
    });
  }
};

// ============================================
// CLAIM REFERRAL MILESTONE REWARD
// ============================================

exports.claimMilestoneReward = async (req, res) => {
  try {
    const userId = req.user._id;
    const milestone = Number(req.body.milestone);

    console.log('🎉 Claiming milestone reward:', milestone, 'for user:', userId);

    const rewardAmount = milestoneReward(milestone);
    if (!rewardAmount) {
      return res.status(400).json({
        success: false,
        message: 'Invalid milestone',
      });
    }

    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
      });
    }

    // Rewards can be switched off at any time (REFERRAL_REWARDS_PAUSED=true); nothing is lost, users claim later.
    if (referralService.rewardsPaused()) {
      return res.status(503).json({
        success: false,
        message: 'Referral rewards are temporarily paused. Your referrals are safe; please try again later.',
      });
    }

    // Eligibility uses referrals that are past the hold and still valid, not the raw counter.
    const counted = user.totalReferrals || 0;
    const mature = await referralService.matureReferralCount(user._id);
    if (mature < milestone) {
      const hold = referralService.holdDays();
      const message = counted >= milestone
        ? `You have ${counted} referrals, but only ${mature} have passed the ${hold}-day check. Rewards unlock as the rest clear it.`
        : `You need ${milestone - counted} more referrals to claim this reward`;
      return res.status(400).json({ success: false, message });
    }

    // Check if already claimed
    const claimedMilestones = user.claimedMilestones || [];
    if (claimedMilestones.includes(milestone)) {
      return res.status(400).json({
        success: false,
        message: 'You have already claimed this milestone reward',
      });
    }

    // Monthly budget: reserve first (atomic), pay, and give the reservation back if nothing was paid.
    const reserved = await referralService.reserveBudget(rewardAmount);
    if (!reserved) {
      return res.status(503).json({
        success: false,
        message: "This month's referral reward budget has been used up. Your referrals are safe; please claim again next month.",
      });
    }

    let credited;
    try {
      // Claim the milestone (ledger key makes a double-claim a no-op).
      credited = await walletLedger.creditOnce({
        userId: user._id, amount: rewardAmount, kind: 'referral_milestone',
        reference: `milestone:${user._id}:${milestone}`,
      });
    } catch (err) {
      await referralService.releaseBudget(rewardAmount).catch(() => {});
      throw err;
    }
    if (credited.duplicate) {
      await referralService.releaseBudget(rewardAmount).catch(() => {});
      // Paid before but the "claimed" mark is missing (an earlier request died half-way): repair it.
      await User.updateOne({ _id: user._id }, { $addToSet: { claimedMilestones: milestone } }).catch(() => {});
      return res.status(400).json({ success: false, message: 'Milestone already claimed' });
    }
    // Atomic bookkeeping: no read-modify-write on a possibly stale copy of the user.
    await User.updateOne(
      { _id: user._id },
      { $inc: { referralEarnings: rewardAmount }, $addToSet: { claimedMilestones: milestone } }
    );

    // History record only. The money has already moved, so a failure here must not look like a failed claim.
    await Transaction.create({
      userId: user._id,
      type: 'referral_bonus',
      amount: rewardAmount,
      status: 'success',
      description: `Milestone reward: ${milestone} referrals`,
      reference: `MILESTONE_${milestone}_${Date.now()}`,
    }).catch((e) => console.error('[referral] could not write history record:', e.message));

    res.json({
      success: true,
      message: `Congratulations! ₦${rewardAmount.toLocaleString()} credited to your wallet`,
      data: {
        milestone,
        rewardAmount,
        newBalance: credited.balanceAfter,
      },
    });
  } catch (error) {
    console.error('❌ Claim Milestone Reward Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to claim milestone reward',
    });
  }
};