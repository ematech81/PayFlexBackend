// Data-loss safety rails: test-DB guard + "users vanished" start-up check.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { connectTestDb, assertLocalUri } = require('./helpers/safeDb');
const { checkDataSanity } = require('../util/dataSanity');

let replSet;
before(async () => {
  replSet = await MongoMemoryReplSet.create({
    binary: { version: process.env.MONGOMS_VERSION || '6.0.14' },
    replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 90000 }],
  });
  await connectTestDb(replSet.getUri(), 'payflex_test_p6');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });

test('test guard accepts only local URIs and refuses Atlas-style ones', () => {
  assert.doesNotThrow(() => assertLocalUri('mongodb://127.0.0.1:27017/?replicaSet=rs0'));
  assert.doesNotThrow(() => assertLocalUri('mongodb://localhost:5000'));
  for (const bad of ['mongodb+srv://u:p@cluster02.oahkute.mongodb.net/PayFlexDb', 'mongodb://u:p@cluster0-shard-00-00.abc.mongodb.net:27017/x', 'mongodb://10.0.0.5:27017/x', '']) {
    assert.throws(() => assertLocalUri(bad), /REFUSING/, bad);
  }
  assert.equal(process.env.MONGO_URI, undefined, 'real connection string is removed from the test process');
});

test('data check: fresh empty DB, healthy DB, and orphaned data', async () => {
  const db = mongoose.connection.db;
  const logs = []; const log = { error: (m) => logs.push(m) };
  await db.collection('users').deleteMany({}); await db.collection('transactions').deleteMany({});
  assert.equal((await checkDataSanity({ env: { NODE_ENV: 'production' }, log })).ok, true, 'brand-new database is fine');

  await db.collection('users').insertOne({ phone: '+2348000000001' });
  await db.collection('transactions').insertOne({ amount: 1 });
  assert.equal((await checkDataSanity({ env: { NODE_ENV: 'production' }, log })).ok, true, 'users + transactions is fine');

  await db.collection('users').deleteMany({});
  await assert.rejects(checkDataSanity({ env: { NODE_ENV: 'production' }, log }), (e) => e.code === 'ORPHANED_DATA');
  const dev = await checkDataSanity({ env: { NODE_ENV: 'development' }, log });
  assert.equal(dev.ok, false); assert.match(logs.at(-1), /users collection is EMPTY/);
  const forced = await checkDataSanity({ env: { NODE_ENV: 'production', ALLOW_ORPHANED_DATA: 'true' }, log });
  assert.equal(forced.ok, false, 'override lets production start but still warns');
});

test('backup then restore round-trips documents exactly and never overwrites', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { backup } = require('../scripts/backupDb'); const { restore } = require('../scripts/restoreDb');
  const db = mongoose.connection.db;
  await db.collection('users').deleteMany({}); await db.collection('transactions').deleteMany({});
  const _id = new mongoose.Types.ObjectId(); const when = new Date('2026-01-02T03:04:05.000Z');
  await db.collection('users').insertOne({ _id, phone: '+2348011111111', walletBalance: 1234.5, createdAt: when, nested: { a: [1, 2] } });
  await db.collection('transactions').insertOne({ userId: _id, amount: 500 });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-backup-'));
  const uri = replSet.getUri();
  const { dir, manifest } = await backup({ uri, dbName: 'payflex_test_p6', outputRoot: root });
  assert.equal(manifest.collections.users.documents, 1);
  assert.equal(manifest.collections.transactions.documents, 1);

  const silent = () => {};
  // A non-empty collection is skipped, never overwritten.
  const skipped = await restore({ dir, uri, dbName: 'payflex_test_p6', yes: true, log: silent });
  assert.equal(skipped.users, 'skipped');
  // Dry run changes nothing.
  await db.collection('users').deleteMany({});
  assert.equal((await restore({ dir, uri, dbName: 'payflex_test_p6', only: 'users', log: silent })).users, 'dry-run');
  assert.equal(await db.collection('users').countDocuments(), 0);
  // Real restore brings the exact document back (ObjectId, Date, numbers, nesting).
  assert.equal((await restore({ dir, uri, dbName: 'payflex_test_p6', yes: true, only: 'users', log: silent })).users, 1);
  const back = await db.collection('users').findOne({ _id });
  assert.equal(back.phone, '+2348011111111'); assert.equal(back.walletBalance, 1234.5);
  assert.equal(back.createdAt.getTime(), when.getTime()); assert.deepEqual(back.nested, { a: [1, 2] });
  fs.rmSync(root, { recursive: true, force: true });
});
