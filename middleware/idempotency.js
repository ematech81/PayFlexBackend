'use strict';

/**
 * idempotency — wrap a purchase route so retries never double-charge.
 *
 * Client sends:  Idempotency-Key: <random 8–100 chars [A-Za-z0-9_.:-]>
 * Same key, same request  → stored response is replayed (header Idempotent-Replayed: true)
 * Same key, still running → 409
 * Same key, different body → 422
 * No key                  → allowed (older app versions) unless REQUIRE_IDEMPOTENCY_KEY=true
 *
 * Must run AFTER `protect` (needs req.user).
 */

const crypto = require('crypto');
const IdempotencyKey = require('../models/idempotencyKey');

const KEY_RE  = /^[A-Za-z0-9_.:-]{8,100}$/;
const TTL_MS  = 24 * 60 * 60 * 1000;

const fingerprintOf = (req) => {
  const { pin, ...rest } = req.body || {};          // never hash/store the PIN
  return crypto
    .createHash('sha256')
    .update(`${req.method}:${req.baseUrl}${req.path}:${JSON.stringify(rest)}`)
    .digest('hex');
};

module.exports = function idempotency() {
  return async (req, res, next) => {
    const key = req.get('Idempotency-Key');

    if (!key) {
      if (process.env.REQUIRE_IDEMPOTENCY_KEY === 'true') {
        return res.status(400).json({ success: false, message: 'Idempotency-Key header is required.' });
      }
      return next();
    }

    if (!KEY_RE.test(key)) {
      return res.status(400).json({ success: false, message: 'Invalid Idempotency-Key.' });
    }

    const userId = req.user?._id || req.user?.id;
    if (!userId) return next();

    const fingerprint = fingerprintOf(req);

    let doc;
    try {
      doc = await IdempotencyKey.create({
        userId, key, fingerprint, state: 'in_progress', expiresAt: new Date(Date.now() + TTL_MS),
      });
    } catch (err) {
      if (err && (err.code === 11000 || /E11000/.test(String(err.message)))) {
        const existing = await IdempotencyKey.findOne({ userId, key }).lean();
        if (!existing) return res.status(409).json({ success: false, message: 'Please retry.' });
        if (existing.fingerprint !== fingerprint) {
          return res.status(422).json({ success: false, message: 'Idempotency-Key was already used for a different request.' });
        }
        if (existing.state === 'done') {
          res.set('Idempotent-Replayed', 'true');
          return res.status(existing.status || 200).json(existing.body);
        }
        return res.status(409).json({
          success: false,
          message: 'This request is already being processed. Please wait a moment and check your history.',
        });
      }
      return next(err);
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const status = res.statusCode;
      let stored;
      try { stored = JSON.parse(JSON.stringify(body)); } catch { stored = { success: false }; }
      IdempotencyKey.updateOne({ _id: doc._id }, { $set: { state: 'done', status, body: stored } })
        .catch((e) => console.error('[idempotency] could not store result:', e.message));
      return originalJson(body);
    };

    return next();
  };
};
