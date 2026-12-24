#!/usr/bin/env node
/**
 * Read-only database backup.  Usage:  node scripts/backupDb.js [outputRoot]
 * Writes one folder per run: <outputRoot>/<UTC timestamp>/<collection>.ndjson  (+ manifest.json)
 * Default outputRoot: ../backups  (outside every git repo; the files contain personal data).
 * Uses Extended JSON so ObjectIds and dates restore exactly. Never writes to the database.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { EJSON } = mongoose.mongo.BSON;

async function backup({ dbName, uri = process.env.MONGO_URI, outputRoot, keep = 14 } = {}) {
  if (!uri) throw new Error('MONGO_URI is not set');
  const root = path.resolve(outputRoot || path.join(__dirname, '..', '..', 'backups'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(root, stamp);
  fs.mkdirSync(dir, { recursive: true });

  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 20000, ...(dbName ? { dbName } : {}) }).asPromise();
  const manifest = { createdAt: new Date().toISOString(), database: conn.name, collections: {} };
  try {
    const cols = (await conn.db.listCollections({}, { nameOnly: true }).toArray())
      .map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
    for (const name of cols) {
      const out = fs.createWriteStream(path.join(dir, `${name}.ndjson`));
      let n = 0;
      for await (const doc of conn.db.collection(name).find({})) {
        if (!out.write(EJSON.stringify(doc, { relaxed: false }) + '\n')) await new Promise((r) => out.once('drain', r));
        n += 1;
      }
      await new Promise((r) => out.end(r));
      const indexes = await conn.db.collection(name).indexes().catch(() => []);
      manifest.collections[name] = { documents: n, indexes: indexes.length };
    }
  } finally {
    await conn.close();
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  // Keep only the newest `keep` backups in this folder.
  const runs = fs.readdirSync(root).filter((d) => /^\d{4}-\d{2}-\d{2}T/.test(d)).sort();
  for (const old of runs.slice(0, Math.max(0, runs.length - keep))) fs.rmSync(path.join(root, old), { recursive: true, force: true });
  return { dir, manifest };
}

if (require.main === module) {
  backup({ outputRoot: process.argv[2] })
    .then(({ dir, manifest }) => {
      const total = Object.values(manifest.collections).reduce((a, c) => a + c.documents, 0);
      console.log(`Backup written to ${dir}\n${Object.keys(manifest.collections).length} collections, ${total} documents.`);
    })
    .catch((e) => { console.error('Backup FAILED:', e.message); process.exit(1); });
}
module.exports = { backup };
