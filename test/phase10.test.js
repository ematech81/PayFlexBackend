// Referral milestones: 20 → ₦2,000 · 80 → ₦5,000 · 150 → ₦15,000 · 250 → ₦30,000 (each claimable once).
process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const rewards = require('../services/referralRewards');

test('reward table is exactly the agreed one', () => {
  assert.deepEqual(rewards.MILESTONES.map((m) => [m.count, m.reward]), [[20, 2000], [80, 5000], [150, 15000], [250, 30000]]);
  assert.equal(rewards.TOTAL_MILESTONE_REWARDS, 52000);
  assert.equal(rewards.milestoneReward(20), 2000); assert.equal(rewards.milestoneReward('80'), 5000);
  for (const old of [10, 25, 50, 100, 0, -20, 20.5, 'abc', null, undefined, NaN, 21, 1000]) {
    assert.equal(rewards.milestoneReward(old), null, String(old));
  }
});

let replSet, User, LedgerEntry, Transaction, ctrl, seq = 0;
before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p10');
  User = require('../models/user'); LedgerEntry = require('../models/ledgerEntry'); Transaction = require('../models/transaction');
  ctrl = require('../controllers/referralController');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });
beforeEach(async () => { await User.collection.deleteMany({}); await LedgerEntry.collection.deleteMany({}); await Transaction.collection.deleteMany({}); });

const fakeRes = () => { const r = { statusCode: 200, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
async function mk(totalReferrals) {
  seq += 1;
  return User.create({ firstName: 'Ref', lastName: 'User', email: `ref${seq}@test.local`, phone: `+23480100${String(seq).padStart(5, '0')}`, passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: 0, totalReferrals });
}
const claim = async (u, milestone) => { const res = fakeRes(); await ctrl.claimMilestoneReward({ user: { _id: u._id }, body: { milestone } }, res); return res; };
const balance = async (u) => (await User.findById(u._id)).walletBalance;

test('old milestones and junk are rejected without paying anything', async () => {
  const u = await mk(500);
  for (const bad of [10, 25, 50, 100, 0, -1, 20.5, 'abc', null, undefined]) {
    const r = await claim(u, bad);
    assert.equal(r.statusCode, 400, String(bad)); assert.equal(r.body.message, 'Invalid milestone');
  }
  assert.equal(await balance(u), 0); assert.equal(await LedgerEntry.countDocuments({ kind: 'referral_milestone' }), 0);
});

test('not enough referrals: refused, with the exact shortfall', async () => {
  const u = await mk(19);
  const r = await claim(u, 20);
  assert.equal(r.statusCode, 400); assert.match(r.body.message, /1 more referrals/);
  assert.equal(await balance(u), 0);
  const none = await mk(0);
  assert.match((await claim(none, 20)).body.message, /20 more referrals/);
});

test('each milestone pays its amount once; claiming again is refused', async () => {
  const u = await mk(20);
  const ok = await claim(u, 20);
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body)); assert.equal(ok.body.data.rewardAmount, 2000);
  assert.equal(await balance(u), 2000);
  assert.equal((await claim(u, 20)).statusCode, 400);
  assert.equal(await balance(u), 2000, 'no second payment');
  assert.equal((await claim(u, 80)).statusCode, 400, '80 not reached yet');
  assert.deepEqual((await User.findById(u._id)).claimedMilestones, [20]);
});

test('reaching 250 referrals: all four milestones pay, ₦52,000 in total', async () => {
  const u = await mk(250);
  for (const [m, amt] of [[20, 2000], [80, 5000], [150, 15000], [250, 30000]]) {
    const r = await claim(u, m); assert.equal(r.statusCode, 200, `${m}: ${JSON.stringify(r.body)}`); assert.equal(r.body.data.rewardAmount, amt);
  }
  assert.equal(await balance(u), 52000);
  assert.equal(await LedgerEntry.countDocuments({ userId: u._id, kind: 'referral_milestone' }), 4);
  assert.equal((await User.findById(u._id)).referralEarnings, 52000);
});

test('two simultaneous claims of the same milestone pay only once', async () => {
  const u = await mk(80);
  const results = await Promise.all([claim(u, 80), claim(u, 80), claim(u, 80)]);
  assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
  assert.equal(await balance(u), 5000);
  assert.equal(await LedgerEntry.countDocuments({ userId: u._id, kind: 'referral_milestone' }), 1);
});

test('referral info tells the app the milestone table and what is already claimed', async () => {
  const u = await mk(150);
  await claim(u, 20); await claim(u, 80);
  const res = fakeRes();
  await ctrl.getReferralInfo({ user: { _id: u._id, firstName: 'Ref', lastName: 'User' } }, res);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.data.milestones.map((m) => [m.count, m.reward]), [[20, 2000], [80, 5000], [150, 15000], [250, 30000]]);
  assert.deepEqual(res.body.data.claimedMilestones, [20, 80]);
});
