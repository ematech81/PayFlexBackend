'use strict';

/**
 * Reviewer (Google Play / app-store review) test login — SAFE BY DEFAULT.
 *
 * Reviewers cannot receive SMS OTPs, so ONE designated account may log in with
 * a fixed access key. Every condition must hold, otherwise this is a no-op:
 *
 *   REVIEWER_LOGIN_ENABLED=true     (anything else = completely off; default off)
 *   REVIEWER_PHONE=<one number>     (only this phone; any other phone is unaffected)
 *   REVIEWER_ACCESS_KEY=<fixed 6 chars A-Z0-9>   (env only; never logged)
 *
 * Limits:
 *   - attempts rate-limited per IP (5 / 15 min)
 *   - money cannot move: see middleware/reviewerGuard.js
 */

const crypto = require('crypto');

function toE164(phone) {
  const p = String(phone || '').trim();
  if (p.startsWith('+')) return p;
  if (/^0\d{10}$/.test(p)) return `+234${p.slice(1)}`;
  if (/^234\d{10}$/.test(p)) return `+${p}`;
  return p;
}

const enabled = () => process.env.REVIEWER_LOGIN_ENABLED === 'true';

function isReviewerPhone(phone) {
  if (!enabled()) return false;
  const configured = process.env.REVIEWER_PHONE;
  if (!configured || !phone) return false;
  return toE164(phone) === toE164(configured);
}

function keyMatches(candidate) {
  const key = process.env.REVIEWER_ACCESS_KEY;
  if (!enabled() || !key || !candidate) return false;
  const a = Buffer.from(String(candidate).trim().toUpperCase());
  const b = Buffer.from(String(key).trim().toUpperCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Tiny in-memory limiter: 5 attempts / 15 min per IP. Resets on restart, which is fine
// for a single designated account.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const attempts = new Map();

function allowAttempt(ip) {
  const now = Date.now();
  const k = String(ip || 'unknown');
  const fresh = (attempts.get(k) || []).filter((t) => now - t < WINDOW_MS);
  if (fresh.length >= MAX_ATTEMPTS) { attempts.set(k, fresh); return false; }
  fresh.push(now);
  attempts.set(k, fresh);
  return true;
}

const _resetForTests = () => attempts.clear();

module.exports = { isReviewerPhone, keyMatches, allowAttempt, toE164, _resetForTests };
