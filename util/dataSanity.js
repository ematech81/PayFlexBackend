const mongoose = require('mongoose');

/**
 * Detects the "users vanished but their money records remain" state: a sign that
 * someone/something deleted the users collection. Orphaned wallets must not keep
 * serving traffic in production.
 *
 * Production: refuse to start (override: ALLOW_ORPHANED_DATA=true after investigating).
 * Elsewhere: loud warning only, so a developer can re-register on a reset database.
 */
async function checkDataSanity({ env = process.env, log = console } = {}) {
  const db = mongoose.connection.db;
  const [users, txs] = await Promise.all([
    db.collection('users').estimatedDocumentCount(),
    db.collection('transactions').estimatedDocumentCount(),
  ]);
  if (users > 0 || txs === 0) return { ok: true, users, txs };

  const msg = `DATA CHECK: the users collection is EMPTY but ${txs} transactions exist. Users may have been deleted. Check Atlas Metrics (Document Deletes) and Activity Feed, and restore from backup if you have one.`;
  const production = env.NODE_ENV === 'production';
  const override = env.ALLOW_ORPHANED_DATA === 'true';
  if (production && !override) {
    const e = new Error(`${msg} Refusing to start. Set ALLOW_ORPHANED_DATA=true only after investigating.`);
    e.code = 'ORPHANED_DATA';
    throw e;
  }
  log.error(`⚠️  ${msg}${production ? ' (continuing: ALLOW_ORPHANED_DATA=true)' : ''}`);
  return { ok: false, users, txs };
}

module.exports = { checkDataSanity };
