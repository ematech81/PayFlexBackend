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
