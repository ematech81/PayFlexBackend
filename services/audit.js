'use strict';

const AuditLog = require('../models/auditLog');

// Anything whose KEY looks sensitive is dropped, whatever its value.
const SENSITIVE_KEY = /pin|otp|token|password|passwd|hash|secret|authorization|cvv|card|bvn|nin|code|key|email|phone/i;

function scrub(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 3) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrub(v, depth + 1));
  if (typeof value === 'object' && !(value instanceof Date)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(k)) continue;
      out[k] = scrub(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return value.slice(0, 200);
  return value;
}

/** Fire-and-forget: an audit failure must never break the request. */
async function record({ event, userId, ip, reference, amount, meta }) {
  try {
    await AuditLog.create({ event, userId, ip, reference, amount, meta: scrub(meta) });
  } catch (err) {
    console.error('[audit] could not write event', event, '-', err.message);
  }
}

module.exports = { record, scrub };
