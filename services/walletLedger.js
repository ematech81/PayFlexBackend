'use strict';

/**
 * walletLedger — the only code that should change a wallet balance.
 *
 *  credit()  $inc the balance and append a ledger entry.
 *  debit()   $inc(-n) ONLY IF balance >= n (single atomic operation — no
 *            read-then-write, so concurrent debits cannot overspend), and
 *            append a ledger entry.
 *
 * Pass a Mongoose `session` to make the balance change, the ledger row and
 * any other writes (e.g. the Transaction status) commit or roll back together.
 * Transactions need a replica set (MongoDB Atlas is one).
 */

const User        = require('../models/user');
const LedgerEntry = require('../models/ledgerEntry');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

class InsufficientFundsError extends Error {
  constructor(message = 'Insufficient wallet balance.') {
    super(message);
    this.name = 'InsufficientFundsError';
    this.code = 'INSUFFICIENT_FUNDS';
  }
}

function _validateAmount(amount) {
  const n = round2(amount);
  if (!Number.isFinite(n) || n <= 0) {
    const err = new Error('Invalid amount.');
    err.code = 'INVALID_AMOUNT';
    throw err;
  }
  return n;
}

async function _write({ userId, direction, amount, balanceAfter, kind, reference, meta, session }) {
  const balanceBefore = round2(direction === 'credit' ? balanceAfter - amount : balanceAfter + amount);
  await LedgerEntry.create(
    [{ userId, direction, amount, balanceBefore, balanceAfter: round2(balanceAfter), kind, reference, meta }],
    session ? { session } : undefined
  );
  return { balanceBefore, balanceAfter: round2(balanceAfter) };
}

async function credit({ userId, amount, kind, reference, meta, session }) {
  const n = _validateAmount(amount);
  const updated = await User.findOneAndUpdate(
    { _id: userId },
    { $inc: { walletBalance: n } },
    { new: true, session }
  );
  if (!updated) throw Object.assign(new Error('User not found.'), { code: 'USER_NOT_FOUND' });
  return _write({ userId, direction: 'credit', amount: n, balanceAfter: updated.walletBalance, kind, reference, meta, session });
}

async function debit({ userId, amount, kind, reference, meta, session }) {
  const n = _validateAmount(amount);
  const updated = await User.findOneAndUpdate(
    { _id: userId, walletBalance: { $gte: n } },
    { $inc: { walletBalance: -n } },
    { new: true, session }
  );
  if (!updated) {
    // Either the user is gone or the balance was too low — both mean "do not proceed".
    throw new InsufficientFundsError();
  }
  return _write({ userId, direction: 'debit', amount: n, balanceAfter: updated.walletBalance, kind, reference, meta, session });
}

/**
 * creditOnce — credit + ledger entry in one Mongo transaction, keyed by
 * (reference, kind). A repeat call is a no-op ({duplicate:true}); the balance
 * change rolls back together with the failed ledger insert, so it can never
 * credit twice. Use for non-session callers (referral rewards, refunds).
 */
async function creditOnce({ userId, amount, kind, reference, meta }) {
  const mongoose = require('mongoose');
  if (!reference) throw new Error('creditOnce requires a reference.');
  const session = await mongoose.startSession();
  try {
    let result;
    try {
      await session.withTransaction(async () => {
        result = await credit({ userId, amount, kind, reference, meta, session });
      });
      return { duplicate: false, ...result };
    } catch (err) {
      if (isDuplicateKeyError(err)) return { duplicate: true };
      throw err;
    }
  } finally {
    session.endSession();
  }
}

const isDuplicateKeyError = (err) =>
  err && (err.code === 11000 || /E11000/.test(String(err.message)));

module.exports = { credit, debit, creditOnce, InsufficientFundsError, isDuplicateKeyError, round2 };
