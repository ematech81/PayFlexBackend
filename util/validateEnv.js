'use strict';

/**
 * Startup environment checks. `fatal` problems stop the server (fail loudly);
 * `warnings` are printed. Phase 5 extends this with provider keys.
 */
function checkAuthEnv(env = process.env) {
  const fatal = [];
  const warnings = [];
  const isProd = env.NODE_ENV === 'production';

  const jwt = env.JWT_SECRET || '';
  if (!jwt) fatal.push('JWT_SECRET is not set.');
  else if (jwt.length < 32) (isProd ? fatal : warnings).push('JWT_SECRET is shorter than 32 characters.');

  if (isProd && !env.ALLOWED_ORIGINS) {
    warnings.push('ALLOWED_ORIGINS is empty in production: browser requests from ANY origin are accepted. Set it to your admin dashboard URL(s).');
  }
  return { fatal, warnings };
}

function assertAuthEnv(env = process.env) {
  const { fatal, warnings } = checkAuthEnv(env);
  warnings.forEach((w) => console.warn(`[env] WARNING: ${w}`));
  if (fatal.length) {
    fatal.forEach((f) => console.error(`[env] FATAL: ${f}`));
    throw new Error(`Invalid environment: ${fatal.join(' ')}`);
  }
}

module.exports = { checkAuthEnv, assertAuthEnv };
