// Developer tools (test money): only an allowlisted account (email AND phone) and never in production.
process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { isDevToolsUser, parseAllowlist, devToolsEnabled } = require('../util/devTools');

const ON = { NODE_ENV: 'development', ENABLE_TEST_FUNDS: 'true', TEST_FUNDS_ALLOWED_USERS: 'Dev.Owner@Example.com|09011495230' };
const owner = { email: 'dev.owner@example.com', phone: '+2349011495230' };

test('allowlist: needs BOTH email and phone; case, +234 / 0 prefixes and spaces are tolerated', () => {
  assert.equal(isDevToolsUser(owner, ON), true);
  assert.equal(isDevToolsUser({ email: ' DEV.OWNER@example.com ', phone: '09011495230' }, ON), true);
  assert.equal(isDevToolsUser({ email: owner.email, phone: '2349011495230' }, ON), true);
  assert.equal(isDevToolsUser({ email: owner.email, phone: '+2348011111111' }, ON), false, 'right email, wrong phone');
  assert.equal(isDevToolsUser({ email: 'someone@else.com', phone: owner.phone }, ON), false, 'right phone, wrong email');
  assert.equal(isDevToolsUser({ email: 'a@b.com', phone: '+2348011111111' }, ON), false);
  assert.equal(isDevToolsUser({ email: null, phone: owner.phone }, ON), false);
  assert.equal(isDevToolsUser({ email: owner.email }, ON), false);
  assert.equal(isDevToolsUser(null, ON), false);
});

test('allowlist fails closed: empty, missing or malformed list means nobody', () => {
  for (const list of [undefined, '', '   ', 'dev.owner@example.com', '|09011495230', 'dev.owner@example.com|123', ',,']) {
    assert.equal(isDevToolsUser(owner, { ...ON, TEST_FUNDS_ALLOWED_USERS: list }), false, String(list));
  }
  assert.deepEqual(parseAllowlist('a@b.com|08011111111, c@d.com|2348022222222'), [
    { email: 'a@b.com', phone: '8011111111' }, { email: 'c@d.com', phone: '8022222222' },
  ]);
});

test('never in production, and off unless the flag is exactly "true"', () => {
  assert.equal(isDevToolsUser(owner, { ...ON, NODE_ENV: 'production' }), false);
  for (const flag of [undefined, '', 'false', 'TRUE', '1', 'yes']) {
    assert.equal(isDevToolsUser(owner, { ...ON, ENABLE_TEST_FUNDS: flag }), false, String(flag));
  }
  assert.equal(devToolsEnabled({ NODE_ENV: 'production', ENABLE_TEST_FUNDS: 'true' }), false);
});

// ── through the controller ───────────────────────────────────────────────────
let replSet, User, LedgerEntry, auth, seq = 0;
before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p8');
  User = require('../models/user'); LedgerEntry = require('../models/ledgerEntry'); auth = require('../controllers/authController');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });
beforeEach(async () => { await User.collection.deleteMany({}); await LedgerEntry.collection.deleteMany({}); });

const fakeRes = () => { const r = { statusCode: 200, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
async function mk(email, phone) {
  seq += 1;
  return User.create({ firstName: 'T', lastName: 'U', email, phone, passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: 0 });
}
const fund = async (u) => { const res = fakeRes(); await auth.addTestFunds({ body: { amount: 1000 }, user: { id: u._id } }, res, (e) => { throw e; }); return res; };
const access = async (u) => { const res = fakeRes(); await auth.devToolsAccess({ user: { id: u._id } }, res); return res.body; };
const withEnv = async (env, fn) => {
  const keys = ['NODE_ENV', 'ENABLE_TEST_FUNDS', 'TEST_FUNDS_ALLOWED_USERS']; const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { return await fn(); } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
};

test('only the allowlisted account can add test funds; everyone else gets the same 404 as "feature off"', async () => {
  const me = await mk(owner.email, owner.phone);
  const samePhoneOtherEmail = await mk('imposter@example.com', '+2349011495231');
  const sameEmailOtherPhone = await mk('other@example.com', '+2348099999999');
  const stranger = await mk('stranger@example.com', '+2348088888888');

  await withEnv(ON, async () => {
    assert.equal((await fund(stranger)).statusCode, 404);
    assert.equal((await fund(samePhoneOtherEmail)).statusCode, 404);
    assert.equal((await fund(sameEmailOtherPhone)).statusCode, 404);
    assert.equal((await User.findById(stranger._id)).walletBalance, 0);
    assert.equal(await LedgerEntry.countDocuments({ kind: 'test_funds' }), 0);

    const ok = await fund(me);
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal((await User.findById(me._id)).walletBalance, 1000);
    assert.equal(await LedgerEntry.countDocuments({ kind: 'test_funds', userId: me._id }), 1);
  });
});

test('the allowlisted account is still refused in production or with the flag off', async () => {
  const me = await mk(owner.email, owner.phone);
  await withEnv({ ...ON, NODE_ENV: 'production' }, async () => assert.equal((await fund(me)).statusCode, 404));
  await withEnv({ ...ON, ENABLE_TEST_FUNDS: undefined }, async () => assert.equal((await fund(me)).statusCode, 404));
  assert.equal((await User.findById(me._id)).walletBalance, 0);
});

test('dev-tools access endpoint tells the app who may see the card (and nothing more)', async () => {
  const me = await mk(owner.email, owner.phone);
  const stranger = await mk('stranger@example.com', '+2348088888888');
  await withEnv(ON, async () => {
    assert.deepEqual(await access(me), { success: true, enabled: true });
    assert.deepEqual(await access(stranger), { success: true, enabled: false });
  });
  await withEnv({ ...ON, NODE_ENV: 'production' }, async () => assert.deepEqual(await access(me), { success: true, enabled: false }));
  await withEnv({ ...ON, TEST_FUNDS_ALLOWED_USERS: '' }, async () => assert.deepEqual(await access(me), { success: true, enabled: false }));
});
