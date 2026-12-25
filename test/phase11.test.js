// Referrals: a referral counts only after the referred user's first qualifying wallet funding.
process.env.NODE_ENV = 'test';
process.env.KORA_SECRET_KEY = 'test_secret_not_a_real_key';
process.env.BILLS_PROVIDER = 'vtuafrica';
process.env.JWT_SECRET = 'test-secret-'.repeat(5);

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

let replSet, User, Transaction, LedgerEntry, PendingRegistration, auth, ref, referral, funding, seq = 0;
before(async () => {
  replSet = await MongoMemoryReplSet.create({ binary: { version: process.env.MONGOMS_VERSION || '6.0.14' }, instanceOpts: [{ launchTimeout: 90000 }], replSet: { count: 1 } });
  await require('./helpers/safeDb').connectTestDb(replSet.getUri(), 'payflex_test_p11');
  User = require('../models/user'); Transaction = require('../models/transaction'); LedgerEntry = require('../models/ledgerEntry');
  PendingRegistration = require('../models/PendingRegistration');
  auth = require('../controllers/authController'); ref = require('../controllers/referralController');
  referral = require('../services/referral'); funding = require('../services/walletFunding');
});
after(async () => { await mongoose.disconnect(); await replSet?.stop(); });
beforeEach(async () => { await Promise.all([User, Transaction, LedgerEntry, PendingRegistration].map((m) => m.collection.deleteMany({}))); });

const fakeRes = () => { const r = { statusCode: 200, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
async function mk(extra = {}) {
  seq += 1;
  return User.create({ firstName: 'T', lastName: `U${seq}`, email: `p11_${seq}@test.local`, phone: `+23480110${String(seq).padStart(5, '0')}`, passwordHash: 'x', transactionPinHash: await bcrypt.hash('123456', 4), walletBalance: 0, referralCode: `CODE${seq}X`, ...extra });
}
const total = async (u) => (await User.findById(u._id)).totalReferrals || 0;
async function signUp(referralCode) {
  seq += 1;
  const body = { firstName: 'New', lastName: 'Person', email: `new${seq}@test.local`, phone: `0803${String(2000000 + seq)}`, password: 'Passw0rd!x', acceptedTerms: true, ...(referralCode !== undefined ? { referralCode } : {}) };
  const r = fakeRes(); await auth.register({ body }, r, (e) => { throw e; });
  if (r.statusCode !== 201) return { register: r };
  const v = fakeRes(); await auth.verifyPhoneOtpPublic({ body: { phone: body.phone, otp: r.body.devOtp, deviceId: 'd1' } }, v, (e) => { throw e; });
  return { register: r, verify: v, user: await User.findOne({ email: body.email }) };
}
let topupSeq = 0;
async function topup(user, amount) {
  topupSeq += 1;
  const tx = await Transaction.create({ userId: user._id, type: 'wallet_topup', amount, status: 'pending', reference: `PF_TOPUP_P11_${topupSeq}`, paymentMethod: 'card' });
  return funding.settleTopup({ reference: tx.reference, userId: user._id, fetchCharge: async () => ({ status: 'success', amount, currency: 'NGN' }), source: 'test' });
}

test('sign-up: a valid code links the new user to the referrer; nothing is counted yet', async () => {
  const referrer = await mk({ referralCode: 'ADA123' });
  const { user, verify } = await signUp('ada123 ');          // case/space tolerant
  assert.equal(verify.statusCode, 200, JSON.stringify(verify.body));
  assert.equal(String(user.referredBy), String(referrer._id));
  assert.equal(await total(referrer), 0, 'not counted until the first qualifying funding');
  assert.equal((await User.findById(referrer._id)).walletBalance, 0, 'no instant bonus any more');
  assert.equal(await LedgerEntry.countDocuments({ userId: referrer._id }), 0);
});

test('sign-up: a wrong code is refused with a clear message; no code is fine', async () => {
  const bad = await signUp('NOPE999');
  assert.equal(bad.register.statusCode, 400); assert.match(bad.register.body.message, /referral code/i);
  assert.equal(await PendingRegistration.countDocuments({}), 0);
  const none = await signUp(undefined);
  assert.equal(none.verify.statusCode, 200); assert.equal(none.user.referredBy, undefined);
  const blank = await signUp('   ');
  assert.equal(blank.verify.statusCode, 200); assert.equal(blank.user.referredBy, undefined);
});

test('sign-up: a deleted/inactive referrer code is not accepted', async () => {
  await mk({ referralCode: 'GONE01', isActive: false });
  assert.equal((await signUp('GONE01')).register.statusCode, 400);
});

test('first qualifying funding counts the referral once; small or repeat fundings do not', async () => {
  const referrer = await mk({ referralCode: 'REF001' });
  const { user } = await signUp('REF001');

  assert.equal((await topup(user, 500)).state, 'credited');
  assert.equal(await total(referrer), 0, 'below the ₦1,000 minimum');
  assert.equal((await User.findById(user._id)).referralQualifiedAt, null);

  assert.equal((await topup(user, 1000)).state, 'credited');
  assert.equal(await total(referrer), 1);
  assert.ok((await User.findById(user._id)).referralQualifiedAt instanceof Date);

  await topup(user, 5000); await topup(user, 1000);
  assert.equal(await total(referrer), 1, 'only the first qualifying funding counts');
  assert.equal((await User.findById(referrer._id)).walletBalance, 0, 'the referrer is paid only by milestones');
});

test('users nobody referred never move any counter', async () => {
  const bystander = await mk();
  const lone = await mk();
  await topup(lone, 20000);
  assert.equal(await total(bystander), 0);
  assert.equal(await User.countDocuments({ totalReferrals: { $gt: 0 } }), 0);
});

test('simultaneous qualification calls count exactly once', async () => {
  const referrer = await mk({ referralCode: 'RACE01' });
  const referred = await mk({ referredBy: referrer._id });
  const results = await Promise.all(Array.from({ length: 8 }, () => referral.qualifyReferral(referred._id, 5000, { log: { error() {} } })));
  assert.equal(results.filter((r) => r.qualified).length, 1);
  assert.equal(await total(referrer), 1);
});

test('test money, bad amounts and a vanished referrer never count or crash', async () => {
  const referrer = await mk({ referralCode: 'TEST01' });
  const referred = await mk({ referredBy: referrer._id });
  for (const amt of [0, -5, 999.99, NaN, undefined, 'abc']) assert.equal((await referral.qualifyReferral(referred._id, amt)).qualified, false, String(amt));
  assert.equal(await total(referrer), 0);

  await User.collection.deleteOne({ _id: referrer._id });   // referrer gone
  const r = await referral.qualifyReferral(referred._id, 5000, { log: { error() {} } });
  assert.equal(r.qualified, false);
  assert.equal((await User.findById(referred._id)).referralQualifiedAt, null, 'no half-done state');
});

test('the minimum is configurable', async () => {
  assert.equal(referral.minFunding({}), 1000);
  assert.equal(referral.minFunding({ REFERRAL_QUALIFY_MIN_FUNDING: '2500' }), 2500);
  assert.equal(referral.minFunding({ REFERRAL_QUALIFY_MIN_FUNDING: 'x' }), 1000);
  assert.equal(referral.minFunding({ REFERRAL_QUALIFY_MIN_FUNDING: '0' }), 1000);
});

test('late "apply code" only links, pays nothing, and has guard rails', async () => {
  const referrer = await mk({ referralCode: 'LATE01' });
  const apply = async (u, code) => { const r = fakeRes(); await ref.applyReferralCode({ user: { _id: u._id }, body: { referralCode: code } }, r); return r; };

  const u = await mk();
  const ok = await apply(u, 'late01');
  assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.rewardAmount, undefined);
  assert.equal(String((await User.findById(u._id)).referredBy), String(referrer._id));
  assert.equal(await total(referrer), 0); assert.equal((await User.findById(referrer._id)).walletBalance, 0);

  assert.equal((await apply(u, 'late01')).statusCode, 400, 'only once');
  assert.equal((await apply(await mk(), 'NOPE')).statusCode, 404);
  assert.equal((await apply(referrer, 'LATE01')).statusCode, 400, 'not your own code');

  const old = await mk({ createdAt: new Date(Date.now() - 8 * 86400000) });
  const late = await apply(old, 'LATE01');
  assert.equal(late.statusCode, 400); assert.match(late.body.message, /within 7 days/);
});

test('end to end: referrals qualify one by one and the first milestone becomes claimable at 20', async () => {
  const referrer = await mk({ referralCode: 'E2E001' });
  for (let i = 0; i < 20; i += 1) {
    const f = await mk({ referredBy: referrer._id });
    await topup(f, 1000);
  }
  assert.equal(await total(referrer), 20);
  const info = fakeRes(); await ref.getReferralInfo({ user: { _id: referrer._id, firstName: 'T', lastName: 'U' } }, info);
  assert.equal(info.body.data.totalReferrals, 20);
  assert.equal(info.body.data.pendingReferrals, 0);
  assert.deepEqual(info.body.data.nextMilestone, { count: 20, reward: 2000, remaining: 0 });
  const claim = fakeRes(); await ref.claimMilestoneReward({ user: { _id: referrer._id }, body: { milestone: 20 } }, claim);
  assert.equal(claim.statusCode, 200); assert.equal((await User.findById(referrer._id)).walletBalance, 2000);
});

test('referral info separates counted referrals from pending ones and never exposes more than needed', async () => {
  const referrer = await mk({ referralCode: 'INFO01' });
  const counted = await mk({ referredBy: referrer._id }); await topup(counted, 1000);
  await mk({ referredBy: referrer._id });
  const info = fakeRes(); await ref.getReferralInfo({ user: { _id: referrer._id, firstName: 'T', lastName: 'U' } }, info);
  assert.equal(info.body.data.totalReferrals, 1); assert.equal(info.body.data.pendingReferrals, 1);
  assert.deepEqual(info.body.data.referredUsers.map((u) => u.qualified).sort(), [false, true]);
  assert.equal(info.body.data.nextMilestone.remaining, 19);
  assert.equal(info.body.data.qualifyMinFunding, 1000);
  assert.equal(info.body.data.currentTier, undefined, 'legacy instant-bonus tier fields are gone');

  const v = fakeRes(); await ref.validateReferralCode({ user: { _id: counted._id }, body: { referralCode: 'INFO01' } }, v);
  assert.equal(v.statusCode, 200); assert.equal(v.body.data.referrerEmail, undefined, 'referrer email is no longer leaked');
});
