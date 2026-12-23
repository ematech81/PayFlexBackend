'use strict';

/**
 * Account deletion (Google Play "account deletion" requirement).
 *
 * What is REMOVED / anonymised: name, email, phone, PINs, password hash, devices,
 * push token, profile photo (URL and the Cloudinary file), NIN/BVN data, referral identifiers, OTP/reset
 * codes, and saved passenger profiles. The account is deactivated and can never
 * log in again.
 *
 * What is RETAINED: financial records (Transaction, LedgerEntry and the
 * provider-specific order collections). They reference the user id only, which no
 * longer maps to a person. Retention periods are a legal decision — see
 * PAYFLEX_READINESS.md ("needs a Nigerian fintech lawyer").
 *
 * Guards: deletion is refused while a purchase is still pending/processing, and
 * while the wallet still holds money unless the user explicitly acknowledges it
 * (the balance is then recorded as an `account_closure` ledger debit).
 */

const User             = require('../models/user');
const Transaction      = require('../models/transaction');
const PassengerProfile = require('../models/PassengerProfile');
const SupportReport    = require('../models/supportReport');
const walletLedger     = require('./walletLedger');

const OPEN_STATUSES = ['pending', 'processing'];

/**
 * Remove the profile photo FILE from Cloudinary (the DB link is cleared separately).
 * Best effort: a Cloudinary outage must never block the user's right to delete.
 */
async function removeProfilePhoto(userId) {
  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_SECRET) return { skipped: true };
  try {
    const cloudinary = require('../config/cloudinary');
    await cloudinary.uploader.destroy(`payflex/profile_photos/user_${userId}`, { invalidate: true });
    return { ok: true };
  } catch (err) {
    console.error('[account-deletion] could not remove profile photo:', err.message);
    return { ok: false };
  }
}

async function deleteAccount({ userId, acknowledgeBalance = false, removePhoto = removeProfilePhoto }) {
  const user = await User.findById(userId).select('+walletBalance');
  if (!user) return { ok: false, code: 'NOT_FOUND', message: 'User not found' };

  const open = await Transaction.countDocuments({ userId, status: { $in: OPEN_STATUSES } });
  if (open > 0) {
    return { ok: false, code: 'PENDING_TRANSACTIONS', status: 409,
      message: 'You have a transaction that is still processing. Please try again once it completes.' };
  }

  const balance = Number(user.walletBalance || 0);
  if (balance > 0 && !acknowledgeBalance) {
    return { ok: false, code: 'BALANCE_REMAINING', status: 409, balance,
      message: `Your wallet still holds ₦${balance.toLocaleString()}. Spend it first, or confirm that you accept losing it.` };
  }

  if (balance > 0) {
    await walletLedger.debit({
      userId, amount: balance, kind: 'account_closure',
      reference: `account_closure:${userId}`, meta: { note: 'User acknowledged remaining balance at deletion' },
    });
  }

  await User.updateOne({ _id: userId }, {
    $set: {
      isActive: false,
      firstName: 'Deleted', lastName: 'User',
      email: null,
      phone: `deleted_${userId}`,
      devices: [],
      expoPushToken: null,
      profileImage: null,
      requirePinOnOpen: true,
      isPhoneVerified: false, isEmailVerified: false,
      isNINVerified: false, isBVNVerified: false,
      verificationStatus: 'unverified',
      roles: ['user'],
    },
    $unset: {
      pinHash: '', transactionPinHash: '', passwordHash: '',
      phoneOTP: '', phoneOTPExpires: '', resetCode: '', resetCodeExpires: '',
      emailVerificationToken: '', emailVerificationExpires: '',
      ninVerification: '', bvnVerification: '',
      referralCode: '', referralLink: '',
    },
  }, { runValidators: false });

  if (user.profileImage) await removePhoto(userId);
  await PassengerProfile.deleteMany({ userId });
  await SupportReport.updateMany({ userId }, { $set: { description: '' } });

  return { ok: true };
}

module.exports = { deleteAccount, removeProfilePhoto };
