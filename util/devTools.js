'use strict';

/**
 * Developer tools (test money) — SAFE BY DEFAULT, allowlisted to specific accounts.
 *
 * ALL of these must hold, otherwise nobody gets access (the server answers 404):
 *   NODE_ENV is not "production"                 (hard stop, cannot be overridden)
 *   ENABLE_TEST_FUNDS=true
 *   TEST_FUNDS_ALLOWED_USERS=<email>|<phone>[,<email>|<phone>...]   (env only; never in code)
 *   the signed-in user matches an entry on BOTH email AND phone
 *
 * An empty or missing allowlist means NOBODY (fail closed).
 */

const digitsTail = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const normEmail = (e) => String(e || '').trim().toLowerCase();

function parseAllowlist(raw) {
  return String(raw || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [email, phone] = entry.split('|').map((x) => (x || '').trim());
      return { email: normEmail(email), phone: digitsTail(phone) };
    })
    .filter((e) => e.email && e.phone.length === 10);
}

function devToolsEnabled(env = process.env) {
  return env.NODE_ENV !== 'production' && env.ENABLE_TEST_FUNDS === 'true';
}

function isDevToolsUser(user, env = process.env) {
  if (!user || !devToolsEnabled(env)) return false;
  const email = normEmail(user.email);
  const phone = digitsTail(user.phone);
  if (!email || phone.length !== 10) return false;
  return parseAllowlist(env.TEST_FUNDS_ALLOWED_USERS).some((a) => a.email === email && a.phone === phone);
}

module.exports = { isDevToolsUser, devToolsEnabled, parseAllowlist };
