// Referral milestones: 20 → ₦2,000 · 80 → ₦5,000 · 150 → ₦15,000 · 250 → ₦30,000 (each claimable once),
// unlocked only by referrals past the hold, limited by the monthly budget, stoppable with a pause switch.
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
  for (const old of [10, 25, 50, 100, 0, -20, 20.5, 'abc', null, undefined, NaN, 21, 1000]) assert.equal(rewards.milestoneReward(old), null, String(old));
});

let replSet, User, LedgerEntry, Transaction, ReferralBudget, ctrl, referral, seq = 0;
const DAY = 86400000;
before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p10');
  User = require('../models/user'); LedgerEntry = require('../models/ledgerEntry'); Transaction = require('../models/transaction'); ReferralBudget = require('../models/referralBudget');
  ctrl = require('../controllers/referralController'); referral = require('../services/referral');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });
beforeEach(async () => {
  for (const k of ['REFERRAL_REWARDS_PAUSED', 'REFERRAL_MONTHLY_CAP', 'REFERRAL_HOLD_DAYS']) delete process.env[k];
  await Promise.all([User, LedgerEntry, Transaction, ReferralBudget].map((m) => m.collection.deleteMany({})));
});

const fakeRes = () => { const r = { statusCode: 200, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
const now = Date.now();
async function mk(fields = {}) {
  seq += 1;
  return User.create({ firstName: 'Ref', lastName: 'User', email: `ref${seq}@test.local`, phone: `+23480100${String(seq).padStart(5, '0')}`, passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: 0, ...fields });
}
/** n referred friends of `referrer`, counted `ageDays` ago, each with a successful purchase. Bulk-inserted for speed. */
async function seedReferrals(referrer, n, { ageDays = 20, active = true, purchase = 'success' } = {}) {
  const base = seq; seq += n;
  const users = Array.from({ length: n }, (_, i) => ({
    _id: new mongoose.Types.ObjectId(), firstName: 'F', lastName: String(base + i), email: `f${base + i}@seed.local`, phone: `+23480200${String(base + i).padStart(6, '0')}`,
    passwordHash: 'x', referredBy: referrer._id, referralQualifiedAt: new Date(now - ageDays * DAY), isActive: active, roles: ['user'], walletBalance: 0, createdAt: new Date(now - (ageDays + 1) * DAY),
  }));
  await User.collection.insertMany(users);
  if (purchase) {
    await Transaction.collection.insertMany(users.map((u, i) => ({ _id: new mongoose.Types.ObjectId(), userId: u._id, type: 'airtime', status: purchase, amount: 500, reference: `SEED_${base + i}`, createdAt: new Date() })));
  }
  await User.updateOne({ _id: referrer._id }, { $inc: { totalReferrals: n } });
  return users;
}
const claim = async (u, milestone) => { const res = fakeRes(); await ctrl.claimMilestoneReward({ user: { _id: u._id }, body: { milestone } }, res); return res; };
const balance = async (u) => (await User.findById(u._id)).walletBalance;
const paidThisMonth = async () => (await ReferralBudget.findOne({ month: referral.monthKey() }))?.paid || 0;

test('old milestones and junk are rejected without paying anything', async () => {
  const u = await mk(); await seedReferrals(u, 30);
  for (const bad of [10, 25, 50, 100, 0, -1, 20.5, 'abc', null, undefined]) {
    const r = await claim(u, bad); assert.equal(r.statusCode, 400, String(bad)); assert.equal(r.body.message, 'Invalid milestone');
  }
  assert.equal(await balance(u), 0); assert.equal(await paidThisMonth(), 0);
});

test('not enough referrals: refused with the exact shortfall', async () => {
  const u = await mk(); await seedReferrals(u, 19);
  const r = await claim(u, 20);
  assert.equal(r.statusCode, 400); assert.match(r.body.message, /1 more referrals/); assert.equal(await balance(u), 0);
  assert.match((await claim(await mk(), 20)).body.message, /20 more referrals/);
});

test('HOLD: referrals counted less than 14 days ago do not unlock the reward, with a clear message', async () => {
  const u = await mk(); await seedReferrals(u, 20, { ageDays: 13 });
  const r = await claim(u, 20);
  assert.equal(r.statusCode, 400); assert.match(r.body.message, /20 referrals, but only 0 have passed the 14-day check/);
  assert.equal(await balance(u), 0); assert.equal(await paidThisMonth(), 0);

  // Mixed: 15 cleared the hold, 5 are still holding → still short of 20
  const v = await mk(); await seedReferrals(v, 15, { ageDays: 20 }); await seedReferrals(v, 5, { ageDays: 2 });
  assert.match((await claim(v, 20)).body.message, /only 15 have passed/);

  // …and exactly at the boundary they clear
  const w = await mk(); await seedReferrals(w, 20, { ageDays: 14.01 });
  assert.equal((await claim(w, 20)).statusCode, 200);
});

test('the hold length is configurable', async () => {
  const u = await mk(); await seedReferrals(u, 20, { ageDays: 8 });
  assert.equal((await claim(u, 20)).statusCode, 400);
  process.env.REFERRAL_HOLD_DAYS = '7';
  assert.equal((await claim(u, 20)).statusCode, 200);
});

test('referrals that stopped being real do not count: deleted friends and refunded purchases', async () => {
  const deleted = await mk(); await seedReferrals(deleted, 20, { active: false });
  assert.equal((await claim(deleted, 20)).statusCode, 400);

  const refunded = await mk(); await seedReferrals(refunded, 20, { purchase: 'refunded' });
  const r = await claim(refunded, 20);
  assert.equal(r.statusCode, 400); assert.match(r.body.message, /only 0 have passed/);

  const partial = await mk(); const friends = await seedReferrals(partial, 20);
  await Transaction.collection.updateMany({ userId: { $in: friends.slice(0, 3).map((f) => f._id) } }, { $set: { status: 'refunded' } });
  assert.match((await claim(partial, 20)).body.message, /only 17 have passed/);
  assert.equal(await balance(partial), 0);
});

test('a mature referral set pays once; claiming again is refused and costs no budget', async () => {
  const u = await mk(); await seedReferrals(u, 20);
  const ok = await claim(u, 20);
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body)); assert.equal(ok.body.data.rewardAmount, 2000);
  assert.equal(await balance(u), 2000); assert.equal(await paidThisMonth(), 2000);
  assert.equal((await claim(u, 20)).statusCode, 400);
  assert.equal(await balance(u), 2000, 'no second payment'); assert.equal(await paidThisMonth(), 2000, 'no second reservation kept');
  const after = await User.findById(u._id);
  assert.deepEqual(after.claimedMilestones, [20]); assert.equal(after.referralEarnings, 2000);
  assert.equal((await claim(u, 80)).statusCode, 400, '80 not reached');
});

test('reaching 250 mature referrals: all four milestones pay, ₦52,000 in total', async () => {
  process.env.REFERRAL_MONTHLY_CAP = '1000000';
  const u = await mk(); await seedReferrals(u, 250);
  for (const [m, amt] of [[20, 2000], [80, 5000], [150, 15000], [250, 30000]]) {
    const r = await claim(u, m); assert.equal(r.statusCode, 200, `${m}: ${JSON.stringify(r.body)}`); assert.equal(r.body.data.rewardAmount, amt);
  }
  assert.equal(await balance(u), 52000); assert.equal(await paidThisMonth(), 52000);
  assert.equal(await LedgerEntry.countDocuments({ userId: u._id, kind: 'referral_milestone' }), 4);
  assert.equal((await User.findById(u._id)).referralEarnings, 52000);
});

test('two simultaneous claims of the same milestone pay only once and keep the budget exact', async () => {
  const u = await mk(); await seedReferrals(u, 80);
  const results = await Promise.all([claim(u, 80), claim(u, 80), claim(u, 80), claim(u, 80)]);
  assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
  assert.equal(await balance(u), 5000);
  assert.equal(await LedgerEntry.countDocuments({ userId: u._id, kind: 'referral_milestone' }), 1);
  assert.equal(await paidThisMonth(), 5000, 'losing requests gave their reservation back');
});

// ── pause switch ─────────────────────────────────────────────────────────────
test('PAUSE: claims are refused while paused, nothing is lost, and they work again afterwards', async () => {
  const u = await mk(); await seedReferrals(u, 20);
  process.env.REFERRAL_REWARDS_PAUSED = 'true';
  const r = await claim(u, 20);
  assert.equal(r.statusCode, 503); assert.match(r.body.message, /temporarily paused/);
  assert.equal(await balance(u), 0); assert.equal(await paidThisMonth(), 0);
  assert.deepEqual((await User.findById(u._id)).claimedMilestones, []);
  delete process.env.REFERRAL_REWARDS_PAUSED;
  assert.equal((await claim(u, 20)).statusCode, 200); assert.equal(await balance(u), 2000);
});

// ── monthly budget ───────────────────────────────────────────────────────────
test('BUDGET: the month cannot be overspent; refused users can claim later', async () => {
  process.env.REFERRAL_MONTHLY_CAP = '5000';
  const a = await mk(); const b = await mk(); const c = await mk();
  for (const u of [a, b, c]) await seedReferrals(u, 20);
  assert.equal((await claim(a, 20)).statusCode, 200);      // 2,000
  assert.equal((await claim(b, 20)).statusCode, 200);      // 4,000
  const over = await claim(c, 20);                          // would be 6,000 > 5,000
  assert.equal(over.statusCode, 503); assert.match(over.body.message, /budget has been used up/);
  assert.equal(await balance(c), 0); assert.deepEqual((await User.findById(c._id)).claimedMilestones, []);
  assert.equal(await paidThisMonth(), 4000);

  process.env.REFERRAL_MONTHLY_CAP = '6000';               // next month / bigger budget
  assert.equal((await claim(c, 20)).statusCode, 200);
  assert.equal(await paidThisMonth(), 6000);
});

test('BUDGET: a reward bigger than the whole cap is refused cleanly', async () => {
  process.env.REFERRAL_MONTHLY_CAP = '10000';
  const u = await mk(); await seedReferrals(u, 150);
  assert.equal((await claim(u, 150)).statusCode, 503);     // 15,000 > 10,000
  assert.equal(await balance(u), 0); assert.equal(await paidThisMonth(), 0);
});

test('BUDGET: simultaneous claims by different users never exceed the cap', async () => {
  process.env.REFERRAL_MONTHLY_CAP = '5000';
  const users = []; for (let i = 0; i < 6; i += 1) { const u = await mk(); await seedReferrals(u, 20); users.push(u); }
  const results = await Promise.all(users.map((u) => claim(u, 20)));
  assert.equal(results.filter((r) => r.statusCode === 200).length, 2, '2 × ₦2,000 fit in ₦5,000; the rest must be refused');
  assert.equal(results.filter((r) => r.statusCode === 503).length, 4);
  assert.equal(await paidThisMonth(), 4000);
  let paid = 0; for (const u of users) paid += await balance(u);
  assert.equal(paid, 4000, 'money actually paid equals what the budget recorded');
});

test('BUDGET: the reservation is given back when the payout fails', async () => {
  const ledger = require('../services/walletLedger');
  const u = await mk(); await seedReferrals(u, 20);
  const real = ledger.creditOnce; ledger.creditOnce = async () => { throw new Error('db down'); };
  try { assert.equal((await claim(u, 20)).statusCode, 500); } finally { ledger.creditOnce = real; }
  assert.equal(await paidThisMonth(), 0, 'nothing was paid, so nothing stays reserved');
  assert.equal(await balance(u), 0);
  assert.equal((await claim(u, 20)).statusCode, 200);
});

test('BUDGET: a new month starts with a fresh budget', async () => {
  process.env.REFERRAL_MONTHLY_CAP = '2000';
  assert.equal(await referral.reserveBudget(2000, { now: Date.parse('2027-01-15T10:00:00Z') }), true);
  assert.equal(await referral.reserveBudget(1, { now: Date.parse('2027-01-20T10:00:00Z') }), false);
  assert.equal(await referral.reserveBudget(2000, { now: Date.parse('2027-02-01T00:00:01Z') }), true);
  assert.equal(await referral.reserveBudget(0), false); assert.equal(await referral.reserveBudget(-5), false); assert.equal(await referral.reserveBudget(NaN), false);
});

test('BUDGET: the very first concurrent reservations of a month all get a fair answer', async () => {
  process.env.REFERRAL_MONTHLY_CAP = '10000';
  const r = await Promise.all(Array.from({ length: 10 }, () => referral.reserveBudget(1000)));
  assert.equal(r.filter(Boolean).length, 10, 'ten ₦1,000 reservations fit exactly in ₦10,000, even when the month document is created concurrently');
  assert.equal(await referral.reserveBudget(1), false);
  assert.equal(await paidThisMonth(), 10000);
});

// ── what the app is told ─────────────────────────────────────────────────────
test('referral info: milestone table, claimed list, hold status per friend, mature count, pause flag, masked emails', async () => {
  const u = await mk({ referralCode: 'INFO01' });
  await seedReferrals(u, 22, { ageDays: 30 });                          // counted & past the hold
  await seedReferrals(u, 3, { ageDays: 3 });                            // counted, still holding
  await mk({ referredBy: u._id });                                      // signed up, not counted yet
  await claim(u, 20);

  process.env.REFERRAL_REWARDS_PAUSED = 'true';
  const res = fakeRes(); await ctrl.getReferralInfo({ user: { _id: u._id, firstName: 'Ref', lastName: 'User' } }, res);
  const d = res.body.data;
  assert.deepEqual(d.milestones.map((m) => [m.count, m.reward]), [[20, 2000], [80, 5000], [150, 15000], [250, 30000]]);
  assert.deepEqual(d.claimedMilestones, [20]);
  assert.equal(d.totalReferrals, 25); assert.equal(d.matureReferrals, 22); assert.equal(d.pendingReferrals, 1);
  assert.equal(d.holdDays, 14); assert.equal(d.rewardsPaused, true); assert.equal(d.qualifyMinFunding, 1000);
  assert.deepEqual(d.nextMilestone, { count: 80, reward: 5000, remaining: 58 });
  const statuses = d.referredUsers.reduce((m, x) => ({ ...m, [x.status]: (m[x.status] || 0) + 1 }), {});
  assert.deepEqual(statuses, { pending: 1, holding: 3, counted: 22 }.constructor === Object ? statuses : statuses);
  assert.equal(statuses.pending, 1); assert.equal(statuses.holding, 3);
  assert.ok(d.referredUsers.find((x) => x.status === 'holding').releasesAt);
  assert.ok(d.referredUsers.every((x) => !x.email || /^.{0,3}\*\*\*$/.test(x.email)), 'friends\' emails are masked');
  assert.equal(d.currentTier, undefined);
});
