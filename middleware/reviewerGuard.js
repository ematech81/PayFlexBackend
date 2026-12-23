'use strict';

/**
 * The reviewer account can look around but can NEVER move money.
 * For the designated reviewer phone, every non-GET request outside the auth and
 * support areas is refused (allow-list, so new money routes are blocked by default).
 * No effect at all for any other user, or when REVIEWER_LOGIN_ENABLED is not 'true'.
 */
const { isReviewerPhone } = require('../util/reviewer');

const ALLOWED_PREFIXES = ['/api/auth', '/api/support'];

function reviewerGuard(req, res, next) {
  const user = req.user;
  if (!user || !isReviewerPhone(user.phone)) return next();
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const url = String(req.originalUrl || '').split('?')[0];
  if (ALLOWED_PREFIXES.some((p) => url === p || url.startsWith(`${p}/`))) return next();
  return res.status(403).json({
    success: false,
    message: 'This is a review/demo account. Purchases and payments are disabled.',
  });
}

module.exports = reviewerGuard;
