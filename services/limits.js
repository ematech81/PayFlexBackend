'use strict';

/**
 * Wallet limits — configurable from env, safe defaults, 0 disables a limit.
 *
 *   LIMIT_MAX_FUNDING_SINGLE      max naira for ONE top-up                (default 200000)
 *   LIMIT_MAX_WALLET_BALANCE      wallet balance may not exceed this      (default 500000)
 *   LIMIT_DAILY_PURCHASE_TOTAL    net purchases in a rolling 24 h         (default 300000)
 *   LIMIT_VELOCITY_MAX            purchases allowed in the window         (default 10)
 *   LIMIT_VELOCITY_WINDOW_MIN     velocity window, minutes                (default 10)
 *
 * Funding limits are checked when a top-up is STARTED. A top-up the customer
 * has already paid by card is always credited (we never keep money we took).
 * Purchase limits read the ledger, so they cover every service. Failed or
 * reversed purchases do not count against the daily total.
 */

const LedgerEntry = require('../models/ledgerEntry');

const num = (name, def) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : def;
};

const getLimits = () => ({
  maxFundingSingle:   num('LIMIT_MAX_FUNDING_SINGLE',   200000),
  maxWalletBalance:   num('LIMIT_MAX_WALLET_BALANCE',   500000),
  dailyPurchaseTotal: num('LIMIT_DAILY_PURCHASE_TOTAL', 300000),
  velocityMax:        num('LIMIT_VELOCITY_MAX',         10),
  velocityWindowMin:  num('LIMIT_VELOCITY_WINDOW_MIN',  10),
});

class LimitExceededError extends Error {
  constructor(message, httpStatus = 400, limit) {
    super(message);
    this.name = 'LimitExceededError';
    this.code = 'LIMIT_EXCEEDED';
    this.httpStatus = httpStatus;
    this.limit = limit;
  }
}

const naira = (n) => `₦${Number(n).toLocaleString('en-NG')}`;

function assertFundingAllowed({ amount, currentBalance = 0 }) {
  const L = getLimits();
  const n = Number(amount);
  if (L.maxFundingSingle > 0 && n > L.maxFundingSingle) {
    throw new LimitExceededError(`The maximum you can add in one top-up is ${naira(L.maxFundingSingle)}.`, 400, 'maxFundingSingle');
  }
  if (L.maxWalletBalance > 0 && Number(currentBalance) + n > L.maxWalletBalance) {
    const room = Math.max(0, L.maxWalletBalance - Number(currentBalance));
    throw new LimitExceededError(
      `Your wallet can hold at most ${naira(L.maxWalletBalance)}. You can add up to ${naira(room)} right now.`, 400, 'maxWalletBalance');
  }
}

async function assertPurchaseAllowed({ userId, amount, session }) {
  const L = getLimits();
  const n = Number(amount);
  const now = Date.now();
  const opts = session ? { session } : undefined;

  if (L.dailyPurchaseTotal > 0) {
    const since = new Date(now - 24 * 3600 * 1000);
    const rows = await LedgerEntry.aggregate([
      { $match: { userId, createdAt: { $gte: since },
                  $or: [{ direction: 'debit', kind: 'purchase' }, { direction: 'credit', kind: { $in: ['reversal', 'refund'] } }] } },
      { $group: { _id: '$direction', total: { $sum: '$amount' } } },
    ], opts);
    const spent    = rows.find((r) => r._id === 'debit')?.total  || 0;
    const returned = rows.find((r) => r._id === 'credit')?.total || 0;
    const net = Math.max(0, spent - returned);
    if (net + n > L.dailyPurchaseTotal) {
      throw new LimitExceededError(
        `Daily purchase limit reached (${naira(L.dailyPurchaseTotal)} per 24 hours). Please try again later.`, 400, 'dailyPurchaseTotal');
    }
  }

  if (L.velocityMax > 0 && L.velocityWindowMin > 0) {
    const since = new Date(now - L.velocityWindowMin * 60 * 1000);
    const count = await LedgerEntry.countDocuments({ userId, direction: 'debit', kind: 'purchase', createdAt: { $gte: since } }, opts);
    if (count >= L.velocityMax) {
      throw new LimitExceededError('Too many purchases in a short time. Please wait a few minutes and try again.', 429, 'velocity');
    }
  }
}

module.exports = { getLimits, assertFundingAllowed, assertPurchaseAllowed, LimitExceededError };
