'use strict';

/**
 * Server-side feature flags. All money-OUT features are OFF unless the env flag
 * is exactly 'true'. PayFlex's only money-in action is wallet funding; users
 * must never be able to move money out (Google Play / CBN-licensing posture).
 *
 *   FEATURE_TRANSFERS_ENABLED=true   re-enables /api/transfers and /api/vtransfers
 */

const flags = () => ({
  transfers: process.env.FEATURE_TRANSFERS_ENABLED === 'true',
});

/** Express guard: 404 (not 403) so a disabled route looks like it doesn't exist. */
const requireFeature = (name) => (req, res, next) => {
  if (flags()[name]) return next();
  return res.status(404).json({ success: false, message: 'This feature is not available.' });
};

module.exports = { flags, requireFeature };
