#!/usr/bin/env node
/**
 * Restore from a backup folder made by backupDb.js.
 *   node scripts/restoreDb.js <backupDir>                  -> dry run (prints what it would do)
 *   node scripts/restoreDb.js <backupDir> --yes            -> restores collections that are EMPTY
 *   node scripts/restoreDb.js <backupDir> --yes --collection=users
 * It never overwrites: a collection that already has documents is skipped.
 * Indexes are recreated by the app on next start (mongoose autoIndex).
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const mongoose = require('mongoose');
const { EJSON } = mongoose.mongo.BSON;

async function restore({ dir, dbName, uri = process.env.MONGO_URI, yes = false, only = null, log = console.log }) {
  if (!uri) throw new Error('MONGO_URI is not set');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson')).filter((f) => !only || f === `${only}.ndjson`);
  if (!files.length) throw new Error('No matching .ndjson files in ' + dir);
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 20000, ...(dbName ? { dbName } : {}) }).asPromise();
  const result = {};
  try {
    for (const f of files) {
      const name = f.replace(/\.ndjson$/, '');
      const col = conn.db.collection(name);
      const existing = await col.estimatedDocumentCount();
      if (existing > 0) { log(`skip   ${name}: already has ${existing} documents`); result[name] = 'skipped'; continue; }
      const docs = [];
      const rl = readline.createInterface({ input: fs.createReadStream(path.join(dir, f)), crlfDelay: Infinity });
      for await (const line of rl) if (line.trim()) docs.push(EJSON.parse(line, { relaxed: false }));
      if (!yes) { log(`would restore ${docs.length} documents into ${name}`); result[name] = 'dry-run'; continue; }
      for (let i = 0; i < docs.length; i += 500) await col.insertMany(docs.slice(i, i + 500), { ordered: false });
      log(`restored ${docs.length} documents into ${name}`); result[name] = docs.length;
    }
  } finally { await conn.close(); }
  return result;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--'));
  if (!dir) { console.error('Usage: node scripts/restoreDb.js <backupDir> [--yes] [--collection=name]'); process.exit(1); }
  const only = (args.find((a) => a.startsWith('--collection=')) || '').split('=')[1] || null;
  restore({ dir: path.resolve(dir), yes: args.includes('--yes'), only })
    .then(() => { if (!args.includes('--yes')) console.log('Dry run only. Add --yes to restore.'); })
    .catch((e) => { console.error('Restore FAILED:', e.message); process.exit(1); });
}
module.exports = { restore };
