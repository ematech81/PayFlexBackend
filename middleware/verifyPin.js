const bcrypt = require('bcryptjs');
const User   = require('../models/user');
const audit  = require('../services/audit');

const MAX_ATTEMPTS   = 5;
const LOCK_MS        = 15 * 60 * 1000; // 15-minute lockout after 5 wrong PINs

// Failure counts and lock time are stored on the user document, so a server
// restart (or a second instance) cannot reset them.
module.exports = async function verifyPin(req, res, next) {
  const userId = String(req.user.id);
  const now    = Date.now();

  try {
    const { pin } = req.body;
    if (!pin) {
      return res.status(400).json({ success: false, message: 'Transaction PIN is required' });
    }

    const user = await User.findById(userId).select('+transactionPinHash +txPinFailCount +txPinLockedUntil');

    if (user?.txPinLockedUntil && user.txPinLockedUntil.getTime() > now) {
      const mins = Math.ceil((user.txPinLockedUntil.getTime() - now) / 60_000);
      return res.status(429).json({
        success: false,
        message: `Too many wrong PINs. Try again in ${mins} minute${mins !== 1 ? 's' : ''}.`,
      });
    }

    if (!user?.transactionPinHash) {
      return res.status(403).json({ success: false, message: 'Transaction PIN not set' });
    }

    const isMatch = await bcrypt.compare(String(pin), user.transactionPinHash);

    if (!isMatch) {
      const after = await User.findOneAndUpdate(
        { _id: userId }, { $inc: { txPinFailCount: 1 } }, { new: true }
      ).select('+txPinFailCount');
      const count = after?.txPinFailCount || 0;

      if (count >= MAX_ATTEMPTS) {
        await User.updateOne({ _id: userId }, {
          $set: { txPinFailCount: 0, txPinLockedUntil: new Date(now + LOCK_MS) },
        });
        audit.record({ event: 'txpin_locked', userId: req.user._id, ip: req.ip });
        return res.status(429).json({
          success: false,
          message: 'Too many wrong PINs. Your account is locked for 15 minutes.',
        });
      }
      const left = MAX_ATTEMPTS - count;
      return res.status(403).json({
        success: false,
        message: `Invalid Transaction PIN. ${left} attempt${left !== 1 ? 's' : ''} remaining.`,
      });
    }

    // Correct PIN — clear any prior failures / expired lock (only writes if needed).
    if (user.txPinFailCount > 0 || user.txPinLockedUntil) {
      await User.updateOne({ _id: userId }, { $set: { txPinFailCount: 0 }, $unset: { txPinLockedUntil: '' } });
    }
    next();
  } catch (error) {
    next(error);
  }
};
